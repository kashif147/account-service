// Fail-closed ledger integrity gate (design 2.14): no ledger posting and no batch claim until the unique
// indexes the duplicate protection relies on are confirmed and transactions work. The database is opened
// with autoIndex off (as in production), so nothing builds an index behind the gate's back.
// Fictional data. Run: npm run test:node -- src/tests/ledgerIntegrityGate.test.mjs
import test, { after, beforeEach } from "node:test";
import { seedBatchDetail } from "./helpers/seedBatchDetail.mjs";
import assert from "node:assert";

process.env.LEDGER_GATE_RECHECK_MS = "0"; // re-check on every call, so a repaired index is picked up at once
const { startLedgerDb, TENANT, invoiceLines } = await import("./helpers/ledgerTestDb.mjs");
const { mongoose, models, stop } = await startLedgerDb("ledger_integrity_gate_test");
const journal = await import("../controllers/journal.controller.js");
const gate = await import("../services/ledgerIntegrityGate.service.js");
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const { tick } = await import("../services/batch.processing.cron.service.js");
const { runBatchProcessing } = await import("../services/batch.process.job.service.js");
after(stop);

const BATCH_TYPE = BatchDetail.schema.path("type").enumValues[0];
const GL_KEY = { tenantId: 1, docNo: 1 };
const BAL_KEY = { tenantId: 1, memberId: 1, accountCode: 1, bucket: 1, year: 1, ledgerDomain: 1 };

async function indexNamed(Model, key) {
  const list = await Model.collection.indexes();
  return list.find((i) => JSON.stringify(i.key) === JSON.stringify(key))?.name;
}
async function dropIndex(Model, key) {
  const name = await indexNamed(Model, key);
  if (name) await Model.collection.dropIndex(name);
}
async function nothingWritten() {
  assert.equal(await models.GL.countDocuments({ tenantId: TENANT }), 0);
  assert.equal(await models.MatBal.countDocuments({ tenantId: TENANT }), 0);
  assert.equal(await models.OutboxEvent.countDocuments({}), 0);
}
const post = (docNo) =>
  journal.postBalancedJournal({
    date: new Date("2026-06-01T00:00:00Z"),
    tenantId: TENANT,
    docType: "Invoice",
    docNo,
    memo: "fictional invoice",
    lines: invoiceLines("M-GATE", 1000),
  });
const refused = (code) => (err) => err.status === 503 && err.code === code;

beforeEach(async () => {
  gate.resetLedgerIntegrityGate();
  await models.GL.deleteMany({ tenantId: TENANT });
  await models.MatBal.deleteMany({ tenantId: TENANT });
  await models.OutboxEvent.deleteMany({});
  await BatchDetail.deleteMany({});
  await models.GL.syncIndexes();
  await models.MatBal.syncIndexes();
});

test("all unique indexes present on a replica set: confirmed, posting works", async () => {
  assert.equal(await gate.ensureLedgerIntegrity(), true);
  assert.equal(gate.ledgerIntegrityState().reason, "confirmed");
  await post("GATE-OK");
  assert.equal(await models.GL.countDocuments({ tenantId: TENANT, docNo: "GATE-OK" }), 1);
});

test("GL {tenantId, docNo} unique index missing: posting refused 503, nothing written, never created by the gate", async () => {
  await dropIndex(models.GL, GL_KEY);
  await assert.rejects(post("GATE-NO-GL-INDEX"), refused("LEDGER_INTEGRITY_UNCONFIRMED"));
  await nothingWritten();
  assert.match(gate.ledgerIntegrityState().reason, /gltransactions:tenantId_docNo/);
  assert.equal(await indexNamed(models.GL, GL_KEY), undefined, "the gate verifies the GL index, it never builds it");
});

test("a NON-unique index on the same GL key does not count", async () => {
  await dropIndex(models.GL, GL_KEY);
  await models.GL.collection.createIndex(GL_KEY, { name: "not_unique_docNo" });
  await assert.rejects(post("GATE-NON-UNIQUE"), refused("LEDGER_INTEGRITY_UNCONFIRMED"));
  await nothingWritten();
  await models.GL.collection.dropIndex("not_unique_docNo");
});

test("balance unique index missing: posting refused 503, nothing written", async () => {
  await dropIndex(models.MatBal, BAL_KEY);
  await assert.rejects(post("GATE-NO-BAL-INDEX"), refused("LEDGER_INTEGRITY_UNCONFIRMED"));
  await nothingWritten();
});

test("outbox eventKey index: created by the gate when missing (account-owned), then confirmed", async () => {
  await dropIndex(models.OutboxEvent, { eventKey: 1 });
  assert.equal(await gate.ensureLedgerIntegrity(), true);
  const list = await models.OutboxEvent.collection.indexes();
  assert.ok(list.some((i) => i.unique && JSON.stringify(i.key) === JSON.stringify({ eventKey: 1 })));
});

test("a repaired index is picked up without a restart", async () => {
  await dropIndex(models.GL, GL_KEY);
  await assert.rejects(post("GATE-REPAIR-1"), refused("LEDGER_INTEGRITY_UNCONFIRMED"));
  await models.GL.syncIndexes(); // the migration step
  await post("GATE-REPAIR-2");
  assert.equal(await models.GL.countDocuments({ tenantId: TENANT }), 1);
});

test("unconfirmed: the batch cron claims nothing and the consumer path leaves the batch queued", async () => {
  await dropIndex(models.GL, GL_KEY);
  const b = await seedBatchDetail(BatchDetail, {
    tenantId: TENANT,
    description: "fictional gate batch",
    type: BATCH_TYPE,
    referenceNumber: "GATE-REF-1",
    batchDate: new Date("2026-06-01T00:00:00Z"),
    paymentDate: new Date("2026-06-01T00:00:00Z"),
    createdBy: "fictional-user",
    batchStatus: "queued",
    batchPayments: [],
  });
  await tick();
  let row = await BatchDetail.findById(b._id).lean();
  assert.equal(row.batchStatus, "queued");
  assert.equal(row.processingClaimId ?? null, null);
  const res = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(res.success, false);
  assert.equal(res.code, "LEDGER_INTEGRITY_UNCONFIRMED");
  row = await BatchDetail.findById(b._id).lean();
  assert.equal(row.batchStatus, "queued");
  assert.equal(row.processingClaimId ?? null, null);
  await nothingWritten();
});

test("the gate is checked before every ledger transaction (source check)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../controllers/journal.controller.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("export async function withLedgerTransaction("));
  assert.ok(fn.indexOf("await assertLedgerIntegrity()") < fn.indexOf("mongoose.startSession()"));
});

test("consumer path: a gate deferral publishes no completion event (source check)", async () => {
  const fs = await import("node:fs");
  // the consumer's handler (D4, 2027-01-01: handlers/batchProcessRequested.handler.js) publishes no completion at
  // all; the gate deferral still returns before anything else. Behaviour: batchProcessRequestedHandler.test.mjs.
  const src = fs.readFileSync(new URL("../handlers/batchProcessRequested.handler.js", import.meta.url), "utf8");
  const call = src.indexOf("const result = await run(");
  const deferral = src.indexOf('result?.code === "LEDGER_INTEGRITY_UNCONFIRMED"', call);
  assert.ok(call > 0 && deferral > call);
  const branchEnd = src.indexOf("\n  }", deferral); // the if-block's closing brace
  assert.ok(branchEnd > deferral);
  assert.match(src.slice(deferral, branchEnd), /return \{ outcome: "deferred"/);
  assert.doesNotMatch(src, /publish\(|BATCH_PROCESS_COMPLETED|batch\.process\.completed\.v1"\s*,/);
});

test("the gate is checked at startup (connectDB)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../config/db.js", import.meta.url), "utf8");
  assert.match(src, /ensureLedgerIntegrity\(\{ force: true \}\)/);
});
