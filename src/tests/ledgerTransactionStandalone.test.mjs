// Fail closed: on a mongod that cannot run transactions (standalone), postBalancedJournal refuses with
// 503 LEDGER_TRANSACTIONS_UNAVAILABLE and writes nothing (no non-atomic fallback). Fictional data.
// Run: npm run test:node -- src/tests/ledgerTransactionStandalone.test.mjs
import test, { after } from "node:test";
import assert from "node:assert";

process.env.TEST_MONGOD_STANDALONE = "1"; // before the throwaway mongod is spawned
const { startLedgerDb, TENANT, invoiceLines } = await import("./helpers/ledgerTestDb.mjs");
const { mongoose, models, stop } = await startLedgerDb("ledger_transaction_standalone_test");
const journal = await import("../controllers/journal.controller.js");
after(stop);

test("the test database really is standalone", async () => {
  const h = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.equal(h.setName, undefined);
});

test("standalone mongod: posting is refused, 503 LEDGER_TRANSACTIONS_UNAVAILABLE, nothing written", async () => {
  await assert.rejects(
    journal.postBalancedJournal({
      date: new Date("2026-06-01T00:00:00Z"),
      tenantId: TENANT,
      docType: "Invoice",
      docNo: "TX-STANDALONE",
      memo: "fictional invoice",
      lines: invoiceLines("M-STANDALONE", 1000),
    }),
    (err) => err.status === 503 && err.code === "LEDGER_TRANSACTIONS_UNAVAILABLE"
  );
  assert.equal(await models.GL.countDocuments({ tenantId: TENANT }), 0);
  assert.equal(await models.MatBal.countDocuments({ tenantId: TENANT }), 0);
  assert.equal(await models.OutboxEvent.countDocuments({}), 0);
});

test("standalone mongod: a guarded batch entry (creation, queueing, claims) is refused, 503 BATCH_TRANSACTIONS_UNAVAILABLE, nothing written", async () => {
  const { default: BatchDetail } = await import("../models/batch.detail.model.js");
  const { withBatchEntryGuard } = await import("../services/batch.maintenance.service.js");
  await assert.rejects(
    withBatchEntryGuard((session) => BatchDetail.create([{ tenantId: TENANT, type: BatchDetail.schema.path("type").enumValues[0], referenceNumber: "STANDALONE", batchDate: new Date(), paymentDate: new Date(), createdBy: "fictional" }], { session })),
    (err) => err.status === 503 && err.code === "BATCH_TRANSACTIONS_UNAVAILABLE"
  );
  assert.equal(await BatchDetail.collection.countDocuments({}), 0);
  assert.equal(await mongoose.connection.db.collection("batchMaintenanceGuards").countDocuments({}), 0);
});

test("standalone mongod: queueing a pending batch answers 503 BATCH_TRANSACTIONS_UNAVAILABLE and leaves it pending", async () => {
  const { default: BatchDetail } = await import("../models/batch.detail.model.js");
  const ctl = await import("../controllers/batch.detail.controller.js");
  // seeded with the raw driver: a guarded creation cannot run on a standalone mongod
  const { insertedId } = await BatchDetail.collection.insertOne({ tenantId: TENANT, type: BatchDetail.schema.path("type").enumValues[0], referenceNumber: "STANDALONE-Q", batchStatus: "pending", isDeleted: false, maintenanceLockId: null, batchPayments: [{ _id: new mongoose.Types.ObjectId(), profileId: new mongoose.Types.ObjectId(), membershipNumber: "SQ1", fileRow: { membershipNumber: "SQ1", valueForPeriodSelected: 1000, rowIndex: 1 } }], batchExceptions: [], createdAt: new Date(), updatedAt: new Date() });
  const out = await new Promise((resolve, reject) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(p) { resolve({ status: this.statusCode, body: p }); return this; } };
    const req = { params: { batchDetailId: String(insertedId) }, body: {}, query: {}, headers: {}, tenantId: TENANT, ctx: { tenantId: TENANT }, user: { userType: "CRM", userId: "fictional-finance", tenantId: TENANT } };
    Promise.resolve(ctl.processBatchDetail(req, res)).catch(reject);
  });
  assert.equal(out.status, 503, JSON.stringify(out.body));
  assert.equal(out.body.code, "BATCH_TRANSACTIONS_UNAVAILABLE");
  assert.equal((await BatchDetail.collection.findOne({ _id: insertedId })).batchStatus, "pending");
});
