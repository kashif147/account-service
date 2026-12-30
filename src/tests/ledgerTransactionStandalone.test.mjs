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
