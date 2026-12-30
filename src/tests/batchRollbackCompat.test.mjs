// Rollback compatibility against the ACTUAL approved rollback image (owner, 2026-12-30). The allowlisted image
// 15df6aa7b580 was built from 1dcceb0 (source tree e2237bb6b443, checked below). This file creates real
// protocol-2 states with the current code, then runs 1dcceb0's own code (its queue endpoint, consumer-path
// claim, cron and lease recovery) in a child process against the same throwaway database, and checks that no
// partially posted protocol-2 batch (waiting for a guarded retry, resuming, or frozen) is queued or processed
// again. It also covers the freeze script (rollback plan 3.2), roll-forward after the rollback image ran, and
// the durability of the protocol marker. Throwaway single-node replica set, fictional data.
// Run: npm run test:node -- src/tests/batchRollbackCompat.test.mjs
import test, { after, before } from "node:test";
import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROLLBACK_REF = "1dcceb0";
const ROLLBACK_TREE_PREFIX = "e2237bb6b443"; // source tree of the allowlisted rollback image 15df6aa7b580
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
// the database name ends in _dev: the freeze script's target guard admits DEV databases only
const { mongoose, models, stop, uri } = await startLedgerDb("batch_rollback_compat_dev");
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const { default: BatchPaymentPosting } = await import("../models/batchPaymentPosting.model.js");
const job = await import("../services/batch.process.job.service.js");
const ctl = await import("../controllers/batch.detail.controller.js");
const rec = await import("../services/batch.guardedRecovery.service.js");
const { recoverInterruptedBatches } = await import("../services/batch.recovery.service.js");
const cron = await import("../services/batch.processing.cron.service.js");
const v2 = await import("../services/batch.posting.v2.service.js");
const { publisher } = await import("../rabbitMQ/index.js");
publisher.publish = async () => ({ success: true, eventId: "test" });

const { GL } = models;
const BATCH_TYPE = BatchDetail.schema.path("type").enumValues[0];
const oid = () => new mongoose.Types.ObjectId();
let seq = 0;
let wt = null;

before(() => {
  const tree = execFileSync("git", ["-C", repo, "rev-parse", `${ROLLBACK_REF}^{tree}`]).toString().trim();
  assert.ok(tree.startsWith(ROLLBACK_TREE_PREFIX), `${ROLLBACK_REF} must be the rollback image's source tree (got ${tree})`);
  wt = fs.mkdtempSync(path.join(os.tmpdir(), "as-rollback-image-"));
  fs.rmdirSync(wt);
  execFileSync("git", ["-C", repo, "worktree", "add", "--detach", wt, ROLLBACK_REF], { stdio: "ignore" });
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(wt, "node_modules"));
});
after(async () => {
  if (wt) {
    try { execFileSync("git", ["-C", repo, "worktree", "remove", "--force", wt], { stdio: "ignore" }); } catch { /* already gone */ }
  }
  await stop();
});

// controller call with a CRM finance caller (route middleware is covered in batchValidationFailed.test.mjs)
function callCrm(handler, { params = {}, body = {} } = {}) {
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

async function newBatch({ amounts = [1000, 2000, 3000], status = "pending" } = {}) {
  seq += 1;
  return BatchDetail.create({
    tenantId: TENANT,
    type: BATCH_TYPE,
    referenceNumber: `RB-REF-${seq}`,
    description: `Rollback batch ${seq}`,
    batchDate: new Date("2026-06-01T00:00:00Z"),
    paymentDate: new Date("2026-06-01T00:00:00Z"),
    createdBy: "fictional-staff",
    batchStatus: status,
    batchPayments: amounts.map((a, i) => ({
      profileId: oid(),
      membershipNumber: `RBM${seq}-${i + 1}`,
      fullName: "Fictional Member",
      fileRow: { membershipNumber: `RBM${seq}-${i + 1}`, valueForPeriodSelected: a, rowIndex: i + 1 },
    })),
  });
}
const reload = (b) => BatchDetail.findOne({ _id: b._id, tenantId: TENANT }).lean();
const v2Gl = (b) => GL.countDocuments({ tenantId: TENANT, docNo: { $regex: `^batch-v2-${b._id}-` } });
const anyGl = (b) => GL.countDocuments({ tenantId: TENANT, memo: { $regex: `Ref: ${b.referenceNumber}( |$)` } });
const postings = (b) => BatchPaymentPosting.countDocuments({ tenantId: TENANT, batchDetailId: String(b._id) });
const makeDue = (b) => BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { recoveryNotBefore: new Date(Date.now() - 1000) } });

async function withGlFailing(fromCall, fn) {
  const real = GL.create.bind(GL);
  let n = 0;
  GL.create = async (...a) => {
    n += 1;
    if (n >= fromCall) { const e = new Error("connection reset"); e.name = "MongoNetworkError"; throw e; }
    return real(...a);
  };
  try { return await fn(); } finally { GL.create = real; }
}
async function queueAndClaim(b) {
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { batchStatus: "queued" } });
  return job.runBatchProcessing(String(b._id), TENANT, {});
}
// waiting for a guarded retry, after 1 of 3 payments posted
async function waiting() {
  const b = await newBatch();
  const run = await withGlFailing(2, () => queueAndClaim(b));
  assert.equal(run.recoveryScheduled, true, JSON.stringify(run));
  return b;
}
// a due retry claimed by a worker that then died (resuming)
async function resuming() {
  const b = await waiting();
  await makeDue(b);
  assert.ok(await rec.claimDueRecovery({ claimId: `dead-${oid()}` }));
  return b;
}
// frozen after the attempts ran out (BATCH_RECOVERY_EXHAUSTED)
async function exhausted() {
  const b = await waiting();
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { recoveryAttempts: 3 } });
  await makeDue(b);
  const claimId = `c-${oid()}`;
  assert.ok(await rec.claimDueRecovery({ claimId }));
  const run = await withGlFailing(1, () => job.runBatchProcessing(String(b._id), TENANT, { alreadyClaimed: true, claimId }));
  assert.equal(run.code, "BATCH_RECOVERY_EXHAUSTED", JSON.stringify(run));
  return b;
}
async function processedV2() {
  const b = await newBatch();
  const run = await queueAndClaim(b);
  assert.equal(run.success, true, JSON.stringify(run));
  return b;
}
// validation-failed because two payments share an id (nothing posted): the kind with payments, which an
// earlier image would otherwise queue and post
async function validationFailed() {
  const b = await newBatch({ amounts: [1100, 2200] });
  const first = (await reload(b)).batchPayments[0]._id;
  await BatchDetail.collection.updateOne({ _id: b._id }, { $set: { "batchPayments.1._id": first } });
  const run = await queueAndClaim(b);
  assert.equal(run.validationFailed, true, JSON.stringify(run));
  return b;
}

// runs the rollback image's code against the shared database; returns what it observed
function runRollbackImage(ids, { recoverAfterLease }) {
  const probe = path.join(wt, "rollback-probe.mjs");
  fs.writeFileSync(probe, `
import mongoose from "mongoose";
await mongoose.connect(process.env.CHILD_DB_URL, { autoIndex: false, serverSelectionTimeoutMS: 5000 });
const { default: BatchDetail } = await import("./src/models/batch.detail.model.js");
const ctrl = await import("./src/controllers/batch.detail.controller.js");
const jobOld = await import("./src/services/batch.process.job.service.js");
const cronOld = await import("./src/services/batch.processing.cron.service.js");
const recOld = await import("./src/services/batch.recovery.service.js");
const { publisher } = await import("./src/rabbitMQ/index.js");
publisher.publish = async () => ({ success: true, eventId: "probe" });
const tenant = process.env.PROBE_TENANT;
const ids = JSON.parse(process.env.PROBE_IDS);
const out = { queue: {}, consumer: {}, afterClaims: {}, final: {} };
const snap = async (id) => { const b = await BatchDetail.findById(id).select("batchStatus processingFailedAt processingClaimId").lean(); return { status: b.batchStatus, marker: b.processingFailedAt != null, claim: b.processingClaimId ?? null }; };
for (const id of ids) {
  let code = null;
  const res = { status(c) { code = c; return this; }, json() { return this; } };
  await ctrl.processBatchDetail({ user: { userType: "CRM", userId: "probe-staff", tenantId: tenant }, ctx: { tenantId: tenant }, tenantId: tenant, params: { batchDetailId: id } }, res);
  out.queue[id] = code;
}
for (const id of ids) {
  try { const r = await jobOld.runBatchProcessing(id, tenant, {}); out.consumer[id] = { success: r?.success === true, processed: r?.processed ?? null }; }
  catch (e) { out.consumer[id] = { error: e.message }; }
}
for (let i = 0; i < 3; i += 1) await cronOld.tick();
for (const id of ids) out.afterClaims[id] = await snap(id);
if (process.env.PROBE_RECOVER === "1") {
  await recOld.recoverInterruptedBatches({ leaseMs: 0 });
  for (let i = 0; i < 3; i += 1) await cronOld.tick();
}
cronOld.stopBatchProcessingCron?.();
for (const id of ids) out.final[id] = await snap(id);
console.log("PROBE_RESULT " + JSON.stringify(out));
await mongoose.disconnect();
process.exit(0);
`);
  const r = spawnSync(process.execPath, [probe], {
    cwd: wt,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "test",
      CHILD_DB_URL: uri,
      RABBIT_URL: "amqp://127.0.0.1:1",
      PROBE_TENANT: TENANT,
      PROBE_IDS: JSON.stringify(ids.map(String)),
      PROBE_RECOVER: recoverAfterLease ? "1" : "0",
      LOG_LEVEL: "silent",
    },
    encoding: "utf8",
    timeout: 120000,
  });
  const line = (r.stdout || "").split("\n").find((l) => l.startsWith("PROBE_RESULT "));
  assert.ok(line, `rollback image probe produced no result (exit ${r.status}): ${(r.stderr || "").slice(-2000)}`);
  return JSON.parse(line.slice("PROBE_RESULT ".length));
}

function runFreezeScript(args) {
  const r = spawnSync(process.execPath, [path.join(repo, "scripts/batch-rollback-freeze.js"), ...args], {
    cwd: repo,
    // both names: the script prefers MONGODB_URI, and dotenv-flow never overrides a variable already set
    env: { PATH: process.env.PATH, NODE_ENV: "test", MONGODB_URI: uri, MONGO_URI: uri, RABBIT_URL: "amqp://127.0.0.1:1", LOG_LEVEL: "silent" },
    encoding: "utf8",
    timeout: 60000,
  });
  const start = r.stdout.indexOf("{");
  const end = r.stdout.lastIndexOf("}");
  return { status: r.status, out: start >= 0 ? JSON.parse(r.stdout.slice(start, end + 1)) : null, stdout: r.stdout, stderr: r.stderr };
}

test("the rollback image (1dcceb0) never queues or processes a partially posted protocol-2 batch: waiting for a retry, resuming, or frozen; its lease recovery freezes the in-progress ones; a pending control batch is processed (the probe is live)", async () => {
  const W = await waiting();
  const R = await resuming();
  const X = await exhausted();
  const P = await processedV2();
  const C = await newBatch({ amounts: [1500, 2500] }); // pending, untouched: the rollback image must process it
  const before = {};
  for (const b of [W, R, X, P]) before[b._id] = { gl: await v2Gl(b), postings: await postings(b), any: await anyGl(b) };
  assert.deepEqual([before[W._id].gl, before[R._id].gl, before[X._id].gl, before[P._id].gl], [1, 1, 1, 3]);

  const o = runRollbackImage([W._id, R._id, X._id, P._id, C._id], { recoverAfterLease: true });

  // its queue endpoint: in progress (W, R) and processed (P) 400, frozen (X) 409; the control is queued
  assert.equal(o.queue[W._id], 400);
  assert.equal(o.queue[R._id], 400);
  assert.equal(o.queue[X._id], 409);
  assert.equal(o.queue[P._id], 400);
  assert.equal(o.queue[C._id], 202, "the probe really exercises the rollback image (queued)");
  // its consumer path and cron claimed none of them
  for (const b of [W, R, X, P]) {
    // claims nothing: refused, or (processed) the old job's "already processed" no-op with 0 processed
    assert.ok(o.consumer[b._id].success === false || o.consumer[b._id].processed === 0, `consumer path must not process ${b.referenceNumber}: ${JSON.stringify(o.consumer[b._id])}`);
    assert.notEqual(o.afterClaims[b._id].status, "queued");
  }
  assert.equal(o.afterClaims[W._id].status, "processing_in_progress");
  assert.match(String(o.afterClaims[W._id].claim), /^recovery-/, "the retry's claim, untouched by the rollback image");
  assert.equal(o.afterClaims[X._id].status, "failed");
  assert.equal(o.afterClaims[P._id].status, "processed");
  // after its lease: the in-progress ones are frozen (failed + marker), the safe direction
  for (const b of [W, R]) assert.deepEqual([o.final[b._id].status, o.final[b._id].marker], ["failed", true]);
  assert.deepEqual([o.final[X._id].status, o.final[X._id].marker], ["failed", true]);
  assert.equal(o.final[P._id].status, "processed");
  // not one ledger entry or posting state more, under either protocol's docNo
  for (const b of [W, R, X, P]) {
    assert.equal(await v2Gl(b), before[b._id].gl, `${b.referenceNumber}: no protocol-2 entry added`);
    assert.equal(await postings(b), before[b._id].postings);
    assert.equal(await anyGl(b), before[b._id].any, `${b.referenceNumber}: no old-protocol entry added`);
  }
  // control: the rollback image processed the untouched pending batch, once per payment
  assert.equal(o.final[C._id].status, "processed");
  assert.equal(await anyGl(C), 2);

  // roll forward: the current code never resumes what the rollback image froze
  for (const b of [W, R]) await makeDue(b);
  assert.equal(await rec.claimDueRecovery({ claimId: "forward" }), null);
  await recoverInterruptedBatches();
  await cron.tick();
  for (const b of [W, R, X, P]) assert.equal(await anyGl(b), before[b._id].any);
  for (const b of [W, R, X]) assert.equal((await reload(b)).batchStatus, "failed");
  // the marker survives the rollback image and the roll-forward on every one of them
  for (const b of [W, R, X, P]) assert.equal((await reload(b)).postingProtocol, 2, `${b.referenceNumber} keeps postingProtocol 2`);
});

test("freeze script (rollback plan 3.2): dry run changes nothing; --apply refuses while an old-protocol batch is in progress; then freezes validation-failed and protocol-2 in-progress batches with one compare-and-set each and writes a receipt without member data; the rollback image then refuses them", async () => {
  await BatchDetail.updateMany({ batchStatus: { $in: ["processing_in_progress", "validation_failed", "queued"] }, processingFailedAt: null }, { $set: { batchStatus: "processed" } });
  const W = await waiting();
  const R = await resuming();
  const V = await validationFailed();
  const L = await newBatch();
  await BatchDetail.updateOne({ _id: L._id, tenantId: TENANT }, { $set: { batchStatus: "processing_in_progress", processingClaimId: "old-worker", postingProtocol: null } });

  const dry = runFreezeScript([]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.out.apply, false);
  assert.equal(dry.out.validationFailed.found, 1);
  assert.equal(dry.out.protocol2InProgress.found, 2);
  assert.equal(dry.out.protocol2InProgress.waitingForRetry, 1);
  assert.equal(dry.out.protocol2InProgress.resuming, 1);
  assert.equal(dry.out.legacyInProgress, 1);
  assert.equal((await reload(V)).processingFailedAt, null, "dry run changed nothing");
  assert.equal((await reload(W)).batchStatus, "processing_in_progress");

  // --apply needs the database name and the image ids
  assert.notEqual(runFreezeScript(["--apply"]).status, 0);
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-freeze-receipt-"));
  const args = ["--apply", "--expect-db=batch_rollback_compat_dev", "--from-image=sha256:new-image-example", "--to-image=sha256:15df6aa7b580-example"];
  // drain incomplete: refused, nothing changed
  const refused = runFreezeScript([...args, `--receipt=${path.join(receiptDir, "r1.json")}`]);
  assert.equal(refused.status, 3, refused.stdout + refused.stderr);
  assert.match(refused.out.refused, /drain is incomplete/);
  assert.equal((await reload(V)).processingFailedAt, null);
  assert.equal((await reload(W)).batchStatus, "processing_in_progress");

  // the old-protocol batch finishes (drain), then the freeze
  await BatchDetail.updateOne({ _id: L._id, tenantId: TENANT }, { $set: { batchStatus: "processed" } });
  const receiptFile = path.join(receiptDir, "r2.json");
  const done = runFreezeScript([...args, `--receipt=${receiptFile}`]);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.deepEqual([done.out.validationFailed.frozen, done.out.protocol2InProgress.frozen], [1, 2]);
  const v = await reload(V);
  assert.equal(v.batchStatus, "validation_failed");
  assert.ok(v.processingFailedAt instanceof Date);
  assert.match(v.processingFailureReason, /^ROLLBACK_FREEZE: validation-failed batch/);
  for (const b of [W, R]) {
    const f = await reload(b);
    assert.deepEqual([f.batchStatus, f.requiresReconciliation, f.recoveryState], ["failed", true, null]);
    assert.ok(f.processingFailedAt instanceof Date);
    assert.match(f.processingFailureReason, /^ROLLBACK_FREEZE: protocol-2 batch .* 1 payment\(s\) posted/);
  }
  for (const b of [W, R]) assert.equal((await reload(b)).postingProtocol, 2, "the freeze keeps the marker");
  const receipt = fs.readFileSync(receiptFile, "utf8");
  const parsed = JSON.parse(receipt);
  assert.equal(parsed.kind, "batch-rollback-freeze");
  assert.equal(parsed.toImage, "sha256:15df6aa7b580-example");
  assert.doesNotMatch(receipt, /RBM\d|Fictional Member|RB-REF|profileId|amount/i, "counts only");
  // the refused run wrote no receipt; an existing receipt is never overwritten, checked before any change
  assert.equal(fs.existsSync(path.join(receiptDir, "r1.json")), false);
  assert.equal(runFreezeScript([...args, `--receipt=${receiptFile}`]).status, 2);
  assert.equal(fs.readFileSync(receiptFile, "utf8"), receipt);

  // the rollback image now refuses all three; nothing is posted
  const glBefore = { W: await v2Gl(W), R: await v2Gl(R), V: await anyGl(V) };
  const o = runRollbackImage([W._id, R._id, V._id], { recoverAfterLease: true });
  for (const b of [W, R, V]) {
    assert.equal(o.queue[b._id], 409, `${b.referenceNumber} refused by the rollback image`);
    assert.equal(o.consumer[b._id].success, false);
    assert.equal(o.final[b._id].marker, true);
  }
  assert.deepEqual([await v2Gl(W), await v2Gl(R), await anyGl(V)], [glBefore.W, glBefore.R, glBefore.V]);
  // and the current code refuses to reset the frozen validation-failed batch (marker): no image processes it
  const r = await callCrm(ctl.resetBatchValidation, { params: { batchDetailId: String(V._id) }, body: { reason: "after a rollback" } });
  assert.ok(r.status >= 400 && r.status < 500, `reset refused: ${r.status} ${JSON.stringify(r.body)}`);
  const v2After = await reload(V);
  assert.equal(v2After.batchStatus, "validation_failed");
  assert.ok(v2After.processingFailedAt instanceof Date);
  assert.equal(await anyGl(V), 0);
});

test("the freeze script creates no index or collection, in a dry run or an apply", async () => {
  const snap = async () => {
    const out = {};
    for (const c of await mongoose.connection.db.listCollections().toArray()) {
      out[c.name] = (await mongoose.connection.db.collection(c.name).indexes()).map((i) => JSON.stringify(i)).sort();
    }
    return out;
  };
  const before = await snap();
  assert.equal(runFreezeScript([]).status, 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-freeze-receipt-"));
  const r = runFreezeScript(["--apply", "--expect-db=batch_rollback_compat_dev", "--from-image=sha256:a", "--to-image=sha256:b", `--receipt=${path.join(dir, "r.json")}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(await snap(), before);
});

test("without the freeze, the rollback image queues and processes a validation-failed batch (it does not know the status): no duplicate, since nothing was posted before, but it bypasses the validation; this is why the plan requires the freeze before running it", async () => {
  await BatchDetail.updateMany({ batchStatus: { $in: ["processing_in_progress", "validation_failed", "queued"] }, processingFailedAt: null }, { $set: { batchStatus: "processed" } });
  const V = await validationFailed();
  assert.equal(await anyGl(V), 0);
  const o = runRollbackImage([V._id], { recoverAfterLease: false });
  assert.equal(o.queue[V._id], 202, "documented: the rollback image queues a status it does not know");
  assert.equal(o.final[V._id].status, "processed", "and processes it under the old protocol");
  assert.equal(await anyGl(V), 2, "each payment once: nothing of it had been posted");
});

test("protocol marker is durable and enforced: the payment fence refuses a batch without it; a retry is never claimed without it; the current recovery freezes an in-progress batch without it as legacy", async () => {
  await BatchDetail.updateMany({ batchStatus: { $in: ["processing_in_progress", "validation_failed", "queued"] }, processingFailedAt: null }, { $set: { batchStatus: "processed" } });
  // the per-payment fence requires postingProtocol 2 with the claim
  const b = await newBatch({ amounts: [1000] });
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { batchStatus: "processing_in_progress", processingClaimId: "c1", postingProtocol: null, postingStartedAt: new Date() } });
  const fresh = await reload(b);
  await assert.rejects(
    v2.postBatchPaymentV2({ batch: fresh, claimId: "c1", payment: fresh.batchPayments[0], index: 0, paymentDate: fresh.paymentDate }),
    (e) => e.name === "BatchClaimLostError"
  );
  assert.equal(await v2Gl(b), 0);
  assert.equal(await postings(b), 0);
  // a retry whose marker is missing is never claimed
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { recoveryState: "pending", recoveryNotBefore: new Date(0) } });
  assert.equal(await rec.claimDueRecovery({ claimId: "x" }), null);
  // and the current recovery treats it as legacy: frozen, never scheduled
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { processingProgressAt: new Date(Date.now() - 3600000) } });
  await recoverInterruptedBatches();
  const f = await reload(b);
  assert.equal(f.batchStatus, "failed");
  assert.ok(f.processingFailedAt instanceof Date);
});
