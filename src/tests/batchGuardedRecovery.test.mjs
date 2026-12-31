// Guarded automatic recovery of interrupted protocol-2 batches (increment c2, owner 2026-12-29): at most 3
// attempts, persisted, delayed, reconciled before each retry; stop at once for inconsistencies, invalid
// claims and non-recoverable failures; frozen + finance notified after the third; legacy and failed batches
// never resumed; graceful shutdown stops at a payment boundary. Throwaway single-node replica set,
// fictional data. Run: npm run test:node -- src/tests/batchGuardedRecovery.test.mjs
import test, { after, beforeEach } from "node:test";
import { seedBatchDetail } from "./helpers/seedBatchDetail.mjs";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { mongoose, models, stop } = await startLedgerDb("batch_guarded_recovery_test");
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const { default: BatchPaymentPosting } = await import("../models/batchPaymentPosting.model.js");
const job = await import("../services/batch.process.job.service.js");
const rec = await import("../services/batch.guardedRecovery.service.js");
const { recoverInterruptedBatches } = await import("../services/batch.recovery.service.js");
const cron = await import("../services/batch.processing.cron.service.js");
const { publisher } = await import("../rabbitMQ/index.js");
after(stop);

const { GL, MatBal, OutboxEvent } = models;
const BATCH_TYPE = BatchDetail.schema.path("type").enumValues[0];
const oid = () => new mongoose.Types.ObjectId();
const published = [];
publisher.publish = async (type, data) => { published.push({ type, data }); return { success: true, eventId: "test" }; };
let seq = 0;

async function newBatch({ amounts = [1000, 2000, 3000], status = "queued", extra = {} } = {}) {
  seq += 1;
  return seedBatchDetail(BatchDetail, {
    tenantId: TENANT,
    type: BATCH_TYPE,
    referenceNumber: `GR-REF-${seq}`,
    description: `Guarded recovery batch ${seq}`,
    batchDate: new Date("2026-06-01T00:00:00Z"),
    paymentDate: new Date("2026-06-01T00:00:00Z"),
    createdBy: "fictional-staff",
    batchStatus: status,
    batchPayments: amounts.map((a, i) => ({
      profileId: oid(),
      membershipNumber: `GRM${seq}-${i + 1}`,
      fullName: "Fictional Member",
      fileRow: { membershipNumber: `GRM${seq}-${i + 1}`, valueForPeriodSelected: a, rowIndex: i + 1 },
    })),
    ...extra,
  });
}
const reload = (b) => BatchDetail.findOne({ _id: b._id, tenantId: TENANT }).lean();
const glOf = (b) => GL.countDocuments({ tenantId: TENANT, docNo: { $regex: `^batch-v2-${b._id}-` } });
const makeDue = (b) => BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { recoveryNotBefore: new Date(Date.now() - 1000) } });

// a protocol-2 batch interrupted after `posted` payments (the worker failed with a recoverable error)
async function interruptedAfter(posted, amounts) {
  const b = await newBatch({ amounts });
  const realCreate = GL.create.bind(GL);
  let n = 0;
  GL.create = async (...a) => {
    n += 1;
    if (n === posted + 1) {
      const e = new Error("connection reset");
      e.name = "MongoNetworkError";
      throw e;
    }
    return realCreate(...a);
  };
  let run;
  try {
    run = await job.runBatchProcessing(String(b._id), TENANT, {});
  } finally {
    GL.create = realCreate;
  }
  assert.equal(run.recoveryScheduled, true, JSON.stringify(run));
  return b;
}
async function resume(b) {
  await makeDue(b);
  const claimId = `claim-${oid()}`;
  const got = await rec.claimDueRecovery({ claimId });
  assert.ok(got, "due retry claimed");
  return job.runBatchProcessing(String(b._id), TENANT, { alreadyClaimed: true, claimId });
}
async function withEnv(vars, fn) {
  const was = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

beforeEach(async () => {
  for (const M of [GL, MatBal, OutboxEvent]) await M.deleteMany(M === OutboxEvent ? {} : { tenantId: TENANT });
  await BatchDetail.deleteMany({});
  await BatchPaymentPosting.deleteMany({ tenantId: TENANT });
  published.length = 0;
  job.resetBatchShutdown();
});

test("delays are controlled: 2, 10 and 30 minutes by default, overridable; each attempt is persisted with its history", async () => {
  assert.deepEqual([0, 1, 2, 3].map((i) => rec.recoveryDelayMs(i)), [120000, 600000, 1800000, 1800000]);
  await withEnv({ BATCH_RECOVERY_DELAYS_MS: "5,6" }, async () => assert.deepEqual([0, 1, 2].map((i) => rec.recoveryDelayMs(i)), [5, 6, 6]));
  const b = await interruptedAfter(1);
  const w = await reload(b);
  // scheduled, not begun: no attempt counted yet (counted when the retry is claimed, owner 2026-12-31)
  assert.equal(w.recoveryAttempts, 0);
  assert.equal(w.recoveryKind, "interruption");
  const delay = w.recoveryNotBefore.getTime() - w.recoveryHistory[0].at.getTime();
  assert.ok(Math.abs(delay - 120000) < 1000, `first delay ${delay}`);
  assert.equal(w.recoveryHistory[0].outcome, "scheduled");
  assert.match(w.recoveryLastReason, /^payment [0-9a-f]{24}: MongoNetworkError: connection reset$/, "the cause names the payment id only, no member data");
  // not due: nothing claims it
  assert.equal(await rec.claimDueRecovery({ claimId: "x" }), null);
});

test("the attempt count lives in the database (a restart does not reset it): a batch at 3 attempts is frozen on its next interruption and finance is notified", async () => {
  const b = await interruptedAfter(1);
  // as if two retries had begun (and been interrupted) before a restart: resuming begins the third
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { recoveryAttempts: 2 } });
  const realCreate = GL.create.bind(GL);
  GL.create = async () => { const e = new Error("connection reset"); e.name = "MongoNetworkError"; throw e; };
  let run;
  try {
    run = await resume(b);
  } finally {
    GL.create = realCreate;
  }
  assert.equal(run.code, "BATCH_RECOVERY_EXHAUSTED");
  const f = await reload(b);
  assert.equal(f.batchStatus, "failed");
  assert.ok(f.processingFailedAt);
  assert.equal(f.requiresReconciliation, true);
  assert.equal(f.recoveryAttempts, 3);
  assert.equal(f.processedTransactions, 1, "counts from the posting state");
  const ev = published.filter((p) => p.type === "batch.process.completed.v1").map((p) => JSON.stringify(p.data));
  assert.ok(ev.some((e) => /"status":"failed"/.test(e) && /BATCH_RECOVERY_EXHAUSTED/.test(e) && /"requiresReconciliation":true/.test(e)), "finance notified (completion event, status failed)");
  // never resumed again
  await makeDue(b);
  assert.equal(await rec.claimDueRecovery({ claimId: "y" }), null);
  assert.equal(await glOf(b), 1);
});

test("an inconsistency found when reconciling before the retry: frozen at once (BATCH_INTEGRITY_FAILURE), no retry", async () => {
  const b = await newBatch();
  const claimId = `c-${oid()}`;
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { batchStatus: "processing_in_progress", processingClaimId: claimId, postingProtocol: 2, postingStartedAt: new Date(), processingProgressAt: new Date(Date.now() - 3600000) } });
  // a ledger entry under the batch's docNo with no posting state
  await GL.collection.insertOne({ tenantId: TENANT, docNo: `batch-v2-${b._id}-${b.batchPayments[0]._id}`, docType: "Receipt", date: new Date(), entries: [] });
  const out = await recoverInterruptedBatches();
  assert.equal(out.length, 1);
  assert.equal(out[0].outcome, "frozen");
  const f = await reload(b);
  assert.equal(f.batchStatus, "failed");
  assert.match(f.processingFailureReason, /^BATCH_INTEGRITY_FAILURE: reconciliation before retry failed: .*without its posting state/);
  assert.equal(f.recoveryAttempts || 0, 0, "no attempt was spent");
});

test("a reconciliation that cannot be read changes nothing; the next classification tries again", async () => {
  const b = await newBatch();
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { batchStatus: "processing_in_progress", processingClaimId: "c1", postingProtocol: 2, processingProgressAt: new Date(Date.now() - 3600000) } });
  const real = BatchPaymentPosting.find;
  BatchPaymentPosting.find = () => { throw new Error("simulated read failure"); };
  try {
    assert.deepEqual(await recoverInterruptedBatches(), []);
  } finally {
    BatchPaymentPosting.find = real;
  }
  const u = await reload(b);
  assert.equal(u.batchStatus, "processing_in_progress");
  assert.equal(u.processingClaimId, "c1");
  assert.equal((await recoverInterruptedBatches())[0].outcome, "scheduled");
});

test("a ledger refusal is not recoverable: frozen, never retried", async () => {
  const { default: CoA } = await import("../models/coa.model.js");
  const clearing = (await import("../controllers/journal.controller.js")).resolveBatchClearingCode(BATCH_TYPE);
  const saved = await CoA.findOne({ tenantId: TENANT, code: clearing }).lean();
  await CoA.deleteOne({ tenantId: TENANT, code: clearing });
  const b = await newBatch({ amounts: [1000] });
  let run;
  try {
    run = await job.runBatchProcessing(String(b._id), TENANT, {});
  } finally {
    await CoA.collection.insertOne(saved);
  }
  assert.equal(run.code, "BATCH_POSTING_REFUSED", JSON.stringify(run));
  const f = await reload(b);
  assert.equal(f.batchStatus, "failed");
  assert.equal(f.recoveryState, null);
  assert.equal(f.recoveryAttempts || 0, 0);
});

test("legacy (protocol 1) interrupted batches stay frozen as before; failed batches are never resumed", async () => {
  const legacy = await newBatch();
  await BatchDetail.updateOne({ _id: legacy._id, tenantId: TENANT }, { $set: { batchStatus: "processing_in_progress", processingClaimId: "old", postingProtocol: null, processingProgressAt: new Date(Date.now() - 3600000) } });
  await recoverInterruptedBatches();
  const l = await reload(legacy);
  assert.equal(l.batchStatus, "failed");
  assert.ok(l.processingFailedAt);
  assert.equal(l.recoveryState, null);
  // a failed batch carrying a (tampered) recovery state is not claimed
  const failed = await newBatch({ status: "failed", extra: { processingFailedAt: new Date(), postingProtocol: 2, recoveryState: "pending", recoveryNotBefore: new Date(0) } });
  assert.equal(await rec.claimDueRecovery({ claimId: "z" }), null);
  assert.equal((await reload(failed)).batchStatus, "failed");
});

test("concurrent classifiers schedule one attempt (compare-and-set on claim and progress)", async () => {
  const b = await newBatch();
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { batchStatus: "processing_in_progress", processingClaimId: "c1", postingProtocol: 2, processingProgressAt: new Date(Date.now() - 3600000) } });
  const all = (await Promise.all([1, 2, 3, 4].map(() => recoverInterruptedBatches()))).flat();
  assert.equal(all.filter((c) => c.outcome === "scheduled").length, 1);
  const w = await reload(b);
  assert.equal(w.recoveryAttempts, 0, "scheduled once; not begun, so no attempt counted yet");
  assert.equal(w.recoveryHistory.length, 1);
});

test("the dead worker's claim is revoked: it cannot commit a payment after the retry was scheduled", async () => {
  const b = await interruptedAfter(1);
  const w = await reload(b);
  const v2 = await import("../services/batch.posting.v2.service.js");
  const fresh = await BatchDetail.findOne({ _id: b._id, tenantId: TENANT }).lean();
  await assert.rejects(
    v2.postBatchPaymentV2({ batch: fresh, claimId: "the-old-claim", payment: fresh.batchPayments[1], index: 1, paymentDate: fresh.paymentDate }),
    (e) => e.name === "BatchClaimLostError" || /claim/i.test(e.message)
  );
  assert.equal(await glOf(b), 1);
  assert.match(String(w.processingClaimId), /^recovery-/);
});

test("graceful shutdown: the running batch stops at a payment boundary with a guarded retry; the drain waits for it; the retry completes the batch once", async () => {
  const b = await newBatch({ amounts: [1000, 2000, 3000] });
  assert.equal(await BatchDetail.countDocuments({ batchStatus: "processing_in_progress" }), 0);
  const realCreate = GL.create.bind(GL);
  let release;
  const held = new Promise((r) => (release = r));
  let reached;
  const atFirst = new Promise((r) => (reached = r));
  let n = 0;
  GL.create = async (...a) => {
    n += 1;
    if (n === 1) { reached(); await held; }
    return realCreate(...a);
  };
  let drained;
  try {
    const ticking = cron.tick();
    await atFirst;
    const draining = cron.drainBatchProcessing({ timeoutMs: 10000 });
    release();
    drained = await draining;
    await ticking;
  } finally {
    GL.create = realCreate;
    job.resetBatchShutdown();
  }
  assert.deepEqual(drained, { drained: true, running: true });
  const w = await reload(b);
  assert.equal(w.batchStatus, "processing_in_progress");
  assert.equal(w.recoveryState, "pending");
  assert.match(w.recoveryLastReason, /graceful shutdown/);
  assert.equal(await glOf(b), 1, "the payment in progress completed; nothing after it started");
  const done = await resume(b);
  assert.equal(done.success, true, JSON.stringify(done));
  assert.equal(await glOf(b), 3);
  assert.equal(await BatchPaymentPosting.countDocuments({ tenantId: TENANT, batchDetailId: String(b._id), state: "posted" }), 3);
});

test("rollback safety: a batch waiting for its retry matches none of the earlier images' claim or queue filters; their lease recovery would freeze it", async () => {
  const b = await interruptedAfter(1);
  // 1dcceb0 (allowlisted rollback image): cron claim, consumer-path claim
  assert.equal(await BatchDetail.countDocuments({ _id: b._id, batchStatus: "queued", processingFailedAt: null }), 0);
  assert.equal(await BatchDetail.countDocuments({ _id: b._id, batchStatus: { $in: ["processing", "queued"] }, processingFailedAt: null }), 0);
  // its queue endpoint refuses processed, queued, processing and processing_in_progress before its CAS
  const w = await reload(b);
  assert.ok(["processed", "queued", "processing", "processing_in_progress"].includes(w.batchStatus), "a status the earlier queue endpoint refuses");
  // its lease recovery candidates (processing_in_progress): it would freeze it, the safe direction
  assert.equal(await BatchDetail.countDocuments({ _id: b._id, batchStatus: "processing_in_progress" }), 1);
});
