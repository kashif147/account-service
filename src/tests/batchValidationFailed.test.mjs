// Validation-failed batches (owner 2026-12-29): a batch refused before any financial posting starts
// gets its own status, is never returned to pending automatically, and finance may reset it to pending
// only once nothing posted is positively established; uncertain -> unchanged, contradicted -> frozen
// for reconciliation. Throwaway single-node replica set, fictional data.
// Run: npm run test:node -- src/tests/batchValidationFailed.test.mjs
import test, { after, beforeEach } from "node:test";
import { seedBatchDetail } from "./helpers/seedBatchDetail.mjs";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { mongoose, models, stop } = await startLedgerDb("batch_validation_failed_test");
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const { default: BatchPaymentPosting } = await import("../models/batchPaymentPosting.model.js");
const { runBatchProcessing } = await import("../services/batch.process.job.service.js");
const gate = await import("../services/ledgerIntegrityGate.service.js");
const { publisher } = await import("../rabbitMQ/index.js");
const ctl = await import("../controllers/batch.detail.controller.js");
const { default: batchRoutes } = await import("../routes/batch.detail.routes.js");
after(stop);

const { GL, MatBal, OutboxEvent } = models;
const BATCH_TYPE = BatchDetail.schema.path("type").enumValues[0];
const oid = () => new mongoose.Types.ObjectId();
const published = [];
publisher.publish = async (type, data) => { published.push({ type, data }); return { success: true, eventId: "test" }; };
let seq = 0;

async function newBatch({ amounts = [1000, 2000], status = "queued", extra = {} } = {}) {
  seq += 1;
  return seedBatchDetail(BatchDetail, {
    tenantId: TENANT,
    type: BATCH_TYPE,
    referenceNumber: `VF-REF-${seq}`,
    description: `Validation batch ${seq}`,
    batchDate: new Date("2026-06-01T00:00:00Z"),
    paymentDate: new Date("2026-06-01T00:00:00Z"),
    createdBy: "fictional-staff",
    batchStatus: status,
    batchPayments: amounts.map((a, i) => ({
      profileId: oid(),
      membershipNumber: `VFM${seq}-${i + 1}`,
      fullName: "Fictional Member",
      fileRow: { membershipNumber: `VFM${seq}-${i + 1}`, valueForPeriodSelected: a, rowIndex: i + 1 },
    })),
    ...extra,
  });
}
const reload = (b) => BatchDetail.findOne({ _id: b._id, tenantId: TENANT }).lean();
const glOf = (b) => GL.find({ tenantId: TENANT, docNo: { $regex: `^batch-v2-${b._id}-` } }).lean();
async function duplicateIds(b) {
  await BatchDetail.collection.updateOne({ _id: b._id }, { $set: { "batchPayments.1._id": b.batchPayments[0]._id } });
}
async function validationFailedBatch() {
  const b = await newBatch();
  await duplicateIds(b);
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.code, "BATCH_PAYMENT_IDS_INVALID");
  return b;
}

// controller calls with a CRM finance caller (route middleware is checked separately below)
function call(handler, { params = {}, body = {} } = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    const req = { params, body, query: {}, headers: {}, tenantId: TENANT, ctx: { tenantId: TENANT }, user: { userType: "CRM", userId: "fictional-finance", tenantId: TENANT } };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
const reset = (b, reason = "ids corrected by finance") => call(ctl.resetBatchValidation, { params: { batchDetailId: String(b._id) }, body: { reason } });
const queue = (b) => call(ctl.processBatchDetail, { params: { batchDetailId: String(b._id) } });

beforeEach(async () => {
  for (const M of [GL, MatBal, OutboxEvent]) await M.deleteMany(M === OutboxEvent ? {} : { tenantId: TENANT });
  await BatchDetail.deleteMany({});
  await BatchPaymentPosting.deleteMany({ tenantId: TENANT });
  published.length = 0;
  gate.resetLedgerIntegrityGate();
});

test("payment ids missing or repeated: validation_failed, not failed; no marker, no reconciliation, nothing posted; the event says failed with the code", async () => {
  const b = await newBatch();
  await duplicateIds(b);
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.success, false);
  assert.equal(run.code, "BATCH_PAYMENT_IDS_INVALID");
  assert.equal(run.validationFailed, true);
  const a = await reload(b);
  assert.equal(a.batchStatus, "validation_failed");
  assert.equal(a.processingFailedAt, null, "no permanent failure marker");
  assert.equal(a.requiresReconciliation, false);
  assert.equal(a.validationFailureCode, "BATCH_PAYMENT_IDS_INVALID");
  assert.ok(a.validationFailedAt);
  assert.equal(a.postingStartedAt, null);
  assert.match(a.processingFailureReason, /^BATCH_PAYMENT_IDS_INVALID: .*repeats the id/);
  assert.equal((await glOf(b)).length, 0);
  assert.equal(await BatchPaymentPosting.countDocuments({ tenantId: TENANT, batchDetailId: String(b._id) }), 0);
  const ev = published.filter((p) => p.type === "batch.process.completed.v1");
  assert.equal(ev.length, 1);
  const payload = JSON.stringify(ev[0].data);
  assert.match(payload, /"status":"failed"/, "consumers keep reading failed (notification-service says completed otherwise)");
  assert.match(payload, /"batchStatus":"validation_failed"/);
  assert.match(payload, /BATCH_PAYMENT_IDS_INVALID/);
  assert.match(payload, /nothing was posted/);
  // never returned to pending, never processed again by the job
  const again = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(again.success, false);
  assert.equal((await reload(b)).batchStatus, "validation_failed");
  assert.equal((await glOf(b)).length, 0);
});

test("a batch with no payments reaching the job: validation_failed (was an unrecoverable failed)", async () => {
  const b = await newBatch({ amounts: [] });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.code, "BATCH_EMPTY");
  const a = await reload(b);
  assert.equal(a.batchStatus, "validation_failed");
  assert.equal(a.processingFailedAt, null);
});

test("invalid ids but posted traces exist: not validation_failed; stopped and frozen for reconciliation", async () => {
  const b = await newBatch();
  await duplicateIds(b);
  await GL.collection.insertOne({ tenantId: TENANT, docNo: `batch-v2-${b._id}-${b.batchPayments[0]._id}`, docType: "Receipt", date: new Date(), entries: [] });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.code, "BATCH_INTEGRITY_FAILURE");
  const a = await reload(b);
  assert.equal(a.batchStatus, "failed");
  assert.ok(a.processingFailedAt);
  assert.equal(a.requiresReconciliation, true);
});

test("invalid ids but an old-protocol ledger entry carries the reference: frozen, never validation_failed", async () => {
  const b = await newBatch({ extra: { postingProtocol: 2 } });
  await duplicateIds(b);
  await GL.collection.insertOne({ tenantId: TENANT, docNo: "batch-legacy-1", docType: "Receipt", date: new Date(), memo: `Batch: x | Ref: ${b.referenceNumber} | Member: m Row: 1`, entries: [] });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.code, "BATCH_INTEGRITY_FAILURE");
  assert.equal((await reload(b)).batchStatus, "failed");
});

test("the queue endpoint refuses a validation-failed batch (409 BATCH_VALIDATION_FAILED) and any status it does not know (409 BATCH_NOT_PENDING)", async () => {
  const b = await validationFailedBatch();
  const r = await queue(b);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "BATCH_VALIDATION_FAILED");
  assert.equal(r.body.validationFailureCode, "BATCH_PAYMENT_IDS_INVALID");
  assert.equal((await reload(b)).batchStatus, "validation_failed", "unchanged");
  const odd = await newBatch({ status: "queued_v2" });
  const r2 = await queue(odd);
  assert.equal(r2.status, 409);
  assert.equal(r2.body.code, "BATCH_NOT_PENDING");
  assert.equal((await reload(odd)).batchStatus, "queued_v2", "never re-queued");
  const pending = await newBatch({ status: "pending" });
  const r3 = await queue(pending);
  assert.equal(r3.status, 202, JSON.stringify(r3.body));
  assert.equal((await reload(pending)).batchStatus, "queued");
});

test("reset: a validation-failed batch with nothing posted returns to pending, history kept, protocol cleared; then it can be deleted", async () => {
  const b = await validationFailedBatch();
  const r = await reset(b);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const a = await reload(b);
  assert.equal(a.batchStatus, "pending");
  assert.equal(a.postingProtocol, null, "the legacy-entry check runs again when it is next processed");
  assert.equal(a.validationFailedAt, null);
  assert.equal(a.processingFailureReason, null);
  assert.equal(a.processingFailedAt, null);
  assert.equal(a.validationResets.length, 1);
  assert.equal(a.validationResets[0].by, "fictional-finance");
  assert.equal(a.validationResets[0].code, "BATCH_PAYMENT_IDS_INVALID");
  assert.match(a.validationResets[0].failureReason, /repeats the id/);
  assert.equal(a.validationResets[0].reason, "ids corrected by finance");
  const del = await call(ctl.deleteBatchDetail, { params: { batchDetailId: String(b._id) } });
  assert.equal(del.status, 200, JSON.stringify(del.body));
});

test("reset refused: a reason is required; only a validation-failed batch; a frozen batch stays frozen", async () => {
  const b = await validationFailedBatch();
  const noReason = await reset(b, "");
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "RESET_REASON_REQUIRED");
  const pending = await newBatch({ status: "pending" });
  const r = await reset(pending);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "BATCH_NOT_VALIDATION_FAILED");
  const frozen = await newBatch({ status: "failed", extra: { processingFailedAt: new Date(), requiresReconciliation: true } });
  const r2 = await reset(frozen);
  assert.equal(r2.status, 409);
  assert.equal(r2.body.code, "BATCH_PROCESSING_FAILED");
  assert.equal((await reload(b)).batchStatus, "validation_failed");
});

test("reset fails closed: posted traces found -> frozen for reconciliation, not reset", async () => {
  for (const plant of [
    async (b) => GL.collection.insertOne({ tenantId: TENANT, docNo: `batch-v2-${b._id}-x`, docType: "Receipt", date: new Date(), entries: [] }),
    async (b) => BatchPaymentPosting.collection.insertOne({ tenantId: TENANT, batchDetailId: String(b._id), paymentId: "p", postingKey: `bp:v2:${b._id}:p`, state: "posted" }),
    async (b) => GL.collection.insertOne({ tenantId: TENANT, docNo: `batch-old-${b._id}`, docType: "Receipt", date: new Date(), memo: `Batch: x | Ref: ${b.referenceNumber}`, entries: [] }),
  ]) {
    const b = await validationFailedBatch();
    await plant(b);
    const r = await reset(b);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "BATCH_INTEGRITY_FAILURE");
    assert.ok(r.body.findings.length >= 1);
    const a = await reload(b);
    assert.equal(a.batchStatus, "failed");
    assert.ok(a.processingFailedAt);
    assert.equal(a.requiresReconciliation, true);
    assert.equal(a.validationResets.length, 0);
  }
});

test("reset fails closed: a check that cannot be read changes nothing (503); the ledger gate not ready changes nothing (503)", async () => {
  const b = await validationFailedBatch();
  const real = BatchPaymentPosting.countDocuments;
  BatchPaymentPosting.countDocuments = () => { throw new Error("simulated read failure"); };
  try {
    const r = await reset(b);
    assert.equal(r.status, 503);
    assert.equal(r.body.code, "BATCH_RESET_UNCERTAIN");
  } finally {
    BatchPaymentPosting.countDocuments = real;
  }
  assert.equal((await reload(b)).batchStatus, "validation_failed");

  // the ledger gate: drop the outbox eventKey index it requires and force a re-check
  await OutboxEvent.collection.dropIndex("eventKey_1");
  const realCreate = OutboxEvent.collection.createIndex.bind(OutboxEvent.collection);
  OutboxEvent.collection.createIndex = async () => { throw new Error("simulated: cannot create"); };
  try {
    gate.resetLedgerIntegrityGate();
    const r = await reset(b);
    assert.equal(r.status, 503);
    assert.equal(r.body.code, "LEDGER_INTEGRITY_UNCONFIRMED");
  } finally {
    OutboxEvent.collection.createIndex = realCreate;
    await OutboxEvent.syncIndexes();
    gate.resetLedgerIntegrityGate();
  }
  assert.equal((await reload(b)).batchStatus, "validation_failed");
});

test("reset is one compare-and-set: two concurrent resets -> exactly one 200, one history entry", async () => {
  const b = await validationFailedBatch();
  const rs = await Promise.all([reset(b, "first reason"), reset(b, "second reason")]);
  const ok = rs.filter((r) => r.status === 200);
  assert.equal(ok.length, 1, JSON.stringify(rs.map((r) => [r.status, r.body.code])));
  assert.ok(rs.some((r) => r.status === 409 && ["BATCH_CHANGED", "BATCH_NOT_VALIDATION_FAILED"].includes(r.body.code)));
  assert.equal((await reload(b)).validationResets.length, 1);
});

test("route: POST /reset-validation/:id runs CRM-only, the PDP permission and finance write before the handler", () => {
  const layer = batchRoutes.stack.find((l) => l.route?.path === "/reset-validation/:batchDetailId" && l.route.methods.post);
  assert.ok(layer, "route mounted");
  const names = layer.route.stack.map((s) => s.handle.name);
  const iFinance = names.indexOf("requireFinanceWrite");
  assert.ok(iFinance > 0, `finance write in the chain: ${names.join(",")}`);
  assert.equal(names[names.length - 1], "resetBatchValidation");
  assert.equal(layer.route.stack[layer.route.stack.length - 1].handle.batchMaintenanceWrapped, true, "batch maintenance wrapper (503 while maintenance is not open)");
  assert.ok(names.length >= 4, "CRM, PDP, finance write, handler");
});
