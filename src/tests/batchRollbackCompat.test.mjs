// Rollback compatibility against the ACTUAL approved rollback image (owner, 2026-12-30). The allowlisted image
// 15df6aa7b580 was built from 1dcceb0 (source tree e2237bb6b443, checked below). This file creates real
// protocol-2 states with the current code, then runs 1dcceb0's own code (its queue endpoint, consumer-path
// claim, cron and lease recovery) in a child process against the same throwaway database, and checks that no
// partially posted protocol-2 batch (waiting for a guarded retry, resuming, or frozen) is queued or processed
// again. It also covers the freeze script (rollback plan 3.2), roll-forward after the rollback image ran, and
// the durability of the protocol marker. Throwaway single-node replica set, fictional data.
// Run: npm run test:node -- src/tests/batchRollbackCompat.test.mjs
// Isolated run inside the exact deployed image (scripts/test/rollback-image-isolated.sh): ROLLBACK_SRC_DIR is
// the image's own /app (its source and node_modules, verified file by file against ROLLBACK_TREE_MANIFEST, a
// `git ls-tree -r` of the rollback commit) and ROLLBACK_IMAGE_TEST_DB_URL a throwaway replica set on an
// internal network; nothing else is reachable.
import crypto from "node:crypto";
import { seedBatchDetail } from "./helpers/seedBatchDetail.mjs";
import test, { after, before } from "node:test";
import assert from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROLLBACK_REF = "1dcceb0";
const ROLLBACK_TREE_PREFIX = "e2237bb6b443"; // source tree of the allowlisted rollback image 15df6aa7b580
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const SRC_DIR = process.env.ROLLBACK_SRC_DIR || null;
const MANIFEST = process.env.ROLLBACK_TREE_MANIFEST || null;
const EXTERNAL_DB = process.env.ROLLBACK_IMAGE_TEST_DB_URL || null;
if (SRC_DIR && !MANIFEST) throw new Error("ROLLBACK_SRC_DIR needs ROLLBACK_TREE_MANIFEST (the rollback commit's tree listing)");
// the database name ends in _dev: the freeze script's target guard admits DEV databases only
const { mongoose, models, stop, uri } = await startLedgerDb("batch_rollback_compat_dev", { externalUrl: EXTERNAL_DB });
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const { default: BatchPaymentPosting } = await import("../models/batchPaymentPosting.model.js");
const job = await import("../services/batch.process.job.service.js");
const ctl = await import("../controllers/batch.detail.controller.js");
const rec = await import("../services/batch.guardedRecovery.service.js");
const { recoverInterruptedBatches } = await import("../services/batch.recovery.service.js");
const cron = await import("../services/batch.processing.cron.service.js");
const v2 = await import("../services/batch.posting.v2.service.js");
const { publisher } = await import("../rabbitMQ/index.js");
const maint = await import("../services/batch.maintenance.service.js");
publisher.publish = async () => ({ success: true, eventId: "test" });

const { GL } = models;
const BATCH_TYPE = BatchDetail.schema.path("type").enumValues[0];
const oid = () => new mongoose.Types.ObjectId();
let seq = 0;
let wt = null;

const gitBlobSha = (buf) => crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
// every file of the manifest that runs (src, scripts, bin, package files) is in dir with the same content, and
// src holds no file the commit does not have
function verifyAgainstManifest(dir, manifestFile) {
  const RUNS = /^(src\/|scripts\/|bin\/|package\.json$|package-lock\.json$)/;
  const wanted = new Map();
  for (const line of fs.readFileSync(manifestFile, "utf8").split("\n")) {
    const m = line.match(/^\d+ blob ([0-9a-f]{40})\t(.+)$/);
    if (m && RUNS.test(m[2])) wanted.set(m[2], m[1]);
  }
  assert.ok(wanted.size > 100, `manifest lists ${wanted.size} files`);
  const bad = [];
  for (const [rel, sha] of wanted) {
    const f = path.join(dir, rel);
    if (!fs.existsSync(f)) bad.push(`missing ${rel}`);
    else if (gitBlobSha(fs.readFileSync(f)) !== sha) bad.push(`differs ${rel}`);
  }
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(path.join(dir, "src"))) {
    const rel = path.relative(dir, f).split(path.sep).join("/");
    if (!wanted.has(rel)) bad.push(`extra ${rel}`);
  }
  assert.deepEqual(bad, [], "the rollback source differs from the rollback commit");
  return wanted.size;
}

before(() => {
  if (SRC_DIR) {
    // the exact image's own code and node_modules (the probe file is written into the container's layer)
    verifyAgainstManifest(SRC_DIR, MANIFEST);
    wt = SRC_DIR;
    return;
  }
  const tree = execFileSync("git", ["-C", repo, "rev-parse", `${ROLLBACK_REF}^{tree}`]).toString().trim();
  assert.ok(tree.startsWith(ROLLBACK_TREE_PREFIX), `${ROLLBACK_REF} must be the rollback image's source tree (got ${tree})`);
  wt = fs.mkdtempSync(path.join(os.tmpdir(), "as-rollback-image-"));
  fs.rmdirSync(wt);
  execFileSync("git", ["-C", repo, "worktree", "add", "--detach", wt, ROLLBACK_REF], { stdio: "ignore" });
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(wt, "node_modules"));
});
after(async () => {
  if (wt && SRC_DIR) fs.rmSync(path.join(wt, "rollback-probe.mjs"), { force: true });
  if (wt && !SRC_DIR) {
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
  return seedBatchDetail(BatchDetail, {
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
// Batch maintenance (2026-12-30): the freeze applies only while maintenance is locked; the current code then writes
// no batch (fence), so a writer that does not know the lock (the rollback image, a script) is simulated with the
// raw driver. The lease of the freeze child (1000 ms) applies to the lock's database check too.
let lockSeq = 0;
async function lockForFreeze() {
  const lockId = `rb-freeze-lock-${++lockSeq}`;
  assert.equal((await maint.beginDrain({ lockId, by: "test" })).ok, true);
  const was = process.env.BATCH_PROCESS_LEASE_MS;
  process.env.BATCH_PROCESS_LEASE_MS = "1000";
  try {
    await new Promise((r) => setTimeout(r, 1100));
    const l = await maint.lockAfterDrain({ lockId, by: "test", serviceDownConfirmed: true });
    assert.equal(l.ok, true, JSON.stringify(l));
  } finally {
    if (was === undefined) delete process.env.BATCH_PROCESS_LEASE_MS;
    else process.env.BATCH_PROCESS_LEASE_MS = was;
  }
  return lockId;
}
const { reconcileBeforeRelease } = await import("../services/batch.releaseReconciliation.service.js");
// proposal B: release after a recorded reconciliation; the tests' findings are reviewed by digest
const unlock = async (lockId) => {
  const r = await reconcileBeforeRelease({ lockId, by: "test", apply: true });
  assert.equal(r.refused, undefined, JSON.stringify(r));
  assert.equal((await maint.releaseLock({ lockId, by: "test", findingsReviewedBy: "test", findingsDigest: r.digest })).ok, true);
};
// receipts of the maintenance script go to a throwaway directory, never the repository
const maintReceiptDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-maint-receipt-"));
const maintReceipts = () => fs.readdirSync(maintReceiptDir).map((f) => JSON.parse(fs.readFileSync(path.join(maintReceiptDir, f), "utf8")));
const runMaint = (args) => {
  const r = spawnSync(process.execPath, [path.join(repo, "scripts/batch-maintenance.js"), ...args], { cwd: repo, env: { ...freezeEnv(), BATCH_MAINTENANCE_RECEIPT_DIR: maintReceiptDir }, encoding: "utf8", timeout: 60000 });
  return { status: r.status, out: parseOut(r.stdout || ""), stderr: r.stderr || "" };
};
const rawSet = (b, set) => BatchDetail.collection.updateOne({ _id: b._id }, { $set: { ...set, updatedAt: new Date() } });
// a batch created by a writer that does not know the lock (as the rollback image would create it)
const rawNewBatch = () => BatchDetail.collection.insertOne({ tenantId: TENANT, type: BATCH_TYPE, referenceNumber: `RB-RAW-${++seq}`, batchStatus: "pending", isDeleted: false, batchPayments: [], createdAt: new Date(), updatedAt: new Date() });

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
function runRollbackImage(ids, { recoverAfterLease, queueFirst = true }) {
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
for (const id of (process.env.PROBE_SKIP_QUEUE === "1" ? [] : ids)) {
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
      PROBE_SKIP_QUEUE: queueFirst ? "0" : "1",
      LOG_LEVEL: "silent",
    },
    encoding: "utf8",
    timeout: 120000,
  });
  const line = (r.stdout || "").split("\n").find((l) => l.startsWith("PROBE_RESULT "));
  assert.ok(line, `rollback image probe produced no result (exit ${r.status}): ${(r.stderr || "").slice(-2000)}`);
  return JSON.parse(line.slice("PROBE_RESULT ".length));
}

// short windows for the test: cron interval 200 ms (quiet window >= 400 ms), lease 1 s
const QUIET = "--quiet-ms=1500";
// both names: the script prefers MONGODB_URI, and dotenv-flow never overrides a variable already set
const freezeEnv = () => ({ PATH: process.env.PATH, NODE_ENV: "test", MONGODB_URI: uri, MONGO_URI: uri, RABBIT_URL: "amqp://127.0.0.1:1", LOG_LEVEL: "silent", BATCH_PROCESS_CRON_INTERVAL_MS: "200", BATCH_PROCESS_LEASE_MS: "1000" });
const parseOut = (stdout) => {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  return start >= 0 ? JSON.parse(stdout.slice(start, end + 1)) : null;
};
function runFreezeScript(args) {
  const r = spawnSync(process.execPath, [path.join(repo, "scripts/batch-rollback-freeze.js"), QUIET, ...args], { cwd: repo, env: freezeEnv(), encoding: "utf8", timeout: 60000 });
  return { status: r.status, out: parseOut(r.stdout), stdout: r.stdout, stderr: r.stderr };
}
// runs the script and calls onPhase(name) when it starts watching a quiet window (to write concurrently)
function runFreezeScriptAsync(args, onPhase) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repo, "scripts/batch-rollback-freeze.js"), QUIET, ...args], { cwd: repo, env: freezeEnv() });
    let stdout = "";
    let stderr = "";
    const pending = [];
    child.stdout.on("data", (d) => {
      const before = stdout;
      stdout += d;
      for (const m of stdout.slice(Math.max(0, before.lastIndexOf("\n") + 1)).matchAll(/phase (quiet-before|quiet-after)/g)) pending.push(Promise.resolve(onPhase(m[1])));
    });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", async (status) => {
      await Promise.all(pending);
      resolve({ status, out: parseOut(stdout), stdout, stderr });
    });
  });
}
const settle = () => BatchDetail.updateMany({ batchStatus: { $in: ["processing_in_progress", "validation_failed", "queued"] }, processingFailedAt: null }, { $set: { batchStatus: "processed" } });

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
  assert.equal(dry.out.quietBefore, true);
  assert.equal(dry.out.apply, false);
  assert.equal(dry.out.validationFailed.found, 1);
  assert.equal(dry.out.protocol2InProgress.found, 2);
  assert.equal(dry.out.protocol2InProgress.waitingForRetry, 1);
  assert.equal(dry.out.protocol2InProgress.resuming, 1);
  assert.equal(dry.out.legacyInProgress, 1);
  assert.equal((await reload(V)).processingFailedAt, null, "dry run changed nothing");
  assert.equal((await reload(W)).batchStatus, "processing_in_progress");

  // --apply needs the database name, the image ids and the maintenance lock id
  assert.notEqual(runFreezeScript(["--apply"]).status, 0);
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-freeze-receipt-"));
  const noLock = ["--apply", "--expect-db=batch_rollback_compat_dev", "--from-image=sha256:new-image-example", "--to-image=sha256:15df6aa7b580-example"];
  assert.equal(runFreezeScript([...noLock, `--receipt=${path.join(receiptDir, "r0.json")}`]).status, 2, "--lock-id is required");
  // maintenance not locked: refused before anything is read or changed (enforced quiescence)
  const unlocked = runFreezeScript([...noLock, "--lock-id=rb-not-locked", `--receipt=${path.join(receiptDir, "r0.json")}`]);
  assert.equal(unlocked.status, 3, unlocked.stdout + unlocked.stderr);
  assert.match(unlocked.out.refused, /batch maintenance is not locked under rb-not-locked/);
  assert.equal((await reload(V)).processingFailedAt, null);
  assert.equal(fs.existsSync(path.join(receiptDir, "r0.json")), false);
  const lockId = await lockForFreeze();
  // locked under another id: refused too
  const other = runFreezeScript([...noLock, "--lock-id=rb-other-lock", `--receipt=${path.join(receiptDir, "r0.json")}`]);
  assert.equal(other.status, 3);
  assert.match(other.out.refused, /not locked under rb-other-lock/);
  const args = [...noLock, `--lock-id=${lockId}`];
  // drain incomplete: refused, nothing changed
  const refused = runFreezeScript([...args, `--receipt=${path.join(receiptDir, "r1.json")}`]);
  assert.equal(refused.status, 3, refused.stdout + refused.stderr);
  assert.match(refused.out.refused, /drain is incomplete/);
  assert.equal((await reload(V)).processingFailedAt, null);
  assert.equal((await reload(W)).batchStatus, "processing_in_progress");

  // the old-protocol batch finishes (drain: its old worker, which does not know the lock), then the freeze
  await rawSet(L, { batchStatus: "processed" });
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
  for (const b of [W, R, V]) assert.equal((await reload(b)).maintenanceLockId, lockId, "still held by the lock");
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
  // roll forward: the lock is released; the current code still refuses to reset the frozen validation-failed batch
  // (marker): no image processes it
  await unlock(lockId);
  assert.equal((await reload(V)).maintenanceLockId, null);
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
  // the maintenance lock (its guard document) is the procedure's, created before; the freeze adds nothing
  const lockId = await lockForFreeze();
  const before = await snap();
  assert.equal(runFreezeScript([]).status, 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-freeze-receipt-"));
  const r = runFreezeScript(["--apply", "--expect-db=batch_rollback_compat_dev", `--lock-id=${lockId}`, "--from-image=sha256:a", "--to-image=sha256:b", `--receipt=${path.join(dir, "r.json")}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(await snap(), before);
  await unlock(lockId);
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

test("freeze races: a write during the quiet window before (an active worker or a new submission) refuses with nothing changed; a live worker refuses; a batch submitted after the freeze makes the run incomplete with no receipt", async () => {
  await settle();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-freeze-receipt-"));
  // fixtures first: under the lock nothing of the current code creates or writes a batch
  const V1 = await validationFailed();
  const busy = await newBatch({ amounts: [700] });
  const live = await newBatch({ amounts: [900] });
  const lockId = await lockForFreeze();
  const args = (n) => ["--apply", "--expect-db=batch_rollback_compat_dev", `--lock-id=${lockId}`, "--from-image=sha256:a", "--to-image=sha256:b", `--receipt=${path.join(dir, `${n}.json`)}`];

  // a worker that does not know the lock makes progress while the script watches: refused, nothing changed
  const r1 = await runFreezeScriptAsync(args("r1"), async (phase) => {
    if (phase === "quiet-before") await rawSet(busy, { description: "touched by a worker" });
  });
  assert.equal(r1.status, 3, r1.stdout + r1.stderr);
  assert.equal(r1.out.quietBefore, false);
  assert.match(r1.out.refused, /changed during the quiet window/);
  assert.equal((await reload(V1)).processingFailedAt, null, "nothing changed");
  assert.equal(fs.existsSync(path.join(dir, "r1.json")), false);

  // a new batch submitted while the script watches (by a writer that does not know the lock): refused too
  const r2 = await runFreezeScriptAsync(args("r2"), async (phase) => {
    if (phase === "quiet-before") await rawNewBatch();
  });
  assert.equal(r2.status, 3, r2.stdout + r2.stderr);
  assert.equal((await reload(V1)).processingFailedAt, null);

  // a live worker that does not know the lock (progress inside the lease on a batch not waiting for a retry): refused
  await rawSet(live, { batchStatus: "processing_in_progress", postingProtocol: 2, processingClaimId: "live", processingProgressAt: new Date(Date.now() + 60000) });
  const r3 = await runFreezeScriptAsync(args("r3"), () => {});
  assert.equal(r3.status, 3, r3.stdout + r3.stderr);
  assert.match(r3.out.refused, /being processed now/);
  assert.equal((await reload(V1)).processingFailedAt, null);
  assert.equal((await reload(live)).batchStatus, "processing_in_progress", "a live worker's batch is never touched");
  await rawSet(live, { batchStatus: "processed" });

  // a batch submitted after the freeze (by a writer that does not know the lock): incomplete, no receipt; what was
  // frozen stays frozen (fail closed)
  const r4 = await runFreezeScriptAsync(args("r4"), async (phase) => {
    if (phase === "quiet-after") await rawNewBatch();
  });
  assert.equal(r4.status, 4, r4.stdout + r4.stderr);
  assert.equal(r4.out.quietAfter, false);
  assert.match(r4.stderr, /INCOMPLETE: batch data changed after the freeze/);
  assert.equal(fs.existsSync(path.join(dir, "r4.json")), false);
  assert.ok((await reload(V1)).processingFailedAt instanceof Date);

  // quiet, and the current code's attempts during both windows are refused by the lock (a write matches nothing, a
  // creation is refused): complete, receipt written
  const attempts = [];
  const r5 = await runFreezeScriptAsync(args("r5"), async () => {
    attempts.push((await BatchDetail.updateOne({ _id: busy._id, tenantId: TENANT }, { $set: { description: "current code" } })).matchedCount);
    attempts.push(await newBatch({ amounts: [500] }).then(() => "created", (e) => e.code));
  });
  assert.equal(r5.status, 0, r5.stdout + r5.stderr);
  assert.deepEqual(attempts, [0, "BATCH_MAINTENANCE", 0, "BATCH_MAINTENANCE"]);
  assert.deepEqual([r5.out.quietBefore, r5.out.quietAfter, r5.out.activeWorkers], [true, true, 0]);
  assert.ok(fs.existsSync(path.join(dir, "r5.json")));
  // a window shorter than two cron intervals is refused before anything is read or changed
  const short = spawnSync(process.execPath, [path.join(repo, "scripts/batch-rollback-freeze.js"), "--quiet-ms=100"], { cwd: repo, env: freezeEnv(), encoding: "utf8", timeout: 60000 });
  assert.equal(short.status, 2);
  assert.match(short.stderr, /shorter than two cron intervals/);
  await unlock(lockId);
});

test("the lock does not stop the rollback image: it claims and processes a queued batch the lock holds (stamped), while the current code claims nothing; this is why queued batches need a rule before a rollback (design doc, proposal A)", async () => {
  await settle();
  const Q = await newBatch({ amounts: [1100, 1200] });
  await BatchDetail.updateOne({ _id: Q._id, tenantId: TENANT }, { $set: { batchStatus: "queued" } });
  const lockId = await lockForFreeze();
  assert.equal((await reload(Q)).maintenanceLockId, lockId);
  const current = await job.runBatchProcessing(String(Q._id), TENANT, {});
  assert.equal(current.code, "BATCH_MAINTENANCE", "the current code claims nothing");
  assert.equal(await anyGl(Q), 0);
  const o = runRollbackImage([Q._id], { recoverAfterLease: false });
  assert.equal(o.final[Q._id].status, "processed", "documented: the rollback image ignores the lock");
  assert.equal(await anyGl(Q), 2, "posted by the rollback image under its own protocol (each payment once: nothing was posted before)");
  assert.equal((await reload(Q)).maintenanceLockId, lockId, "the stamp is untouched by it");
  await unlock(lockId);
});

test("proposal A: under the lock, queued batches with no posting traces return to pending (audited, dry run first); a batch with traces stays queued and the freeze refuses; the rollback image then claims nothing from its cron or a stale message", async () => {
  await settle();
  const Q1 = await newBatch({ amounts: [1300, 1400] });
  const Q2 = await newBatch({ amounts: [1500] });
  const QT = await newBatch({ amounts: [1600] }); // queued, but a posting trace exists: never returned
  for (const b of [Q1, Q2, QT]) await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { batchStatus: "queued", queuedAt: new Date(), queueRequestId: `qr-${b._id}` } });
  await BatchPaymentPosting.collection.insertOne({ tenantId: TENANT, batchDetailId: String(QT._id), paymentId: String(QT.batchPayments[0]._id), postingKey: `bp:v2:${QT._id}:${QT.batchPayments[0]._id}`, state: "posted", createdAt: new Date(), updatedAt: new Date() });
  const base = ["--expect-db=batch_rollback_compat_dev", "--by=test-operator"];

  // not locked: refused, dry run included
  const notLocked = runMaint(["requeue-queued", ...base, "--lock-id=rq-not-locked"]);
  assert.equal(notLocked.status, 3, notLocked.stderr);
  const lockId = await lockForFreeze();
  // dry run: counts, nothing changed
  const dry = runMaint(["requeue-queued", ...base, `--lock-id=${lockId}`]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.out.result.queued, 3);
  assert.equal(dry.out.result.eligible, 2);
  assert.equal(dry.out.result.tracesFound, 1);
  assert.equal(dry.out.result.returned, 0);
  for (const b of [Q1, Q2, QT]) assert.equal((await reload(b)).batchStatus, "queued");
  // --apply needs a reason
  assert.equal(runMaint(["requeue-queued", "--apply", ...base, `--lock-id=${lockId}`]).status, 3);
  // apply: the two clean ones return, audited; the traced one stays queued (incomplete, exit 4)
  const ap = runMaint(["requeue-queued", "--apply", ...base, `--lock-id=${lockId}`, "--reason=rollback to the earlier image"]);
  assert.equal(ap.status, 4, ap.stdout + ap.stderr);
  assert.equal(ap.out.result.returned, 2);
  for (const b of [Q1, Q2]) {
    const now = await reload(b);
    assert.equal(now.batchStatus, "pending");
    assert.equal(now.queueRequestId, null);
    assert.equal(now.maintenanceLockId, lockId, "still held by the lock");
    assert.equal(now.maintenanceRequeues.length, 1);
    assert.equal(now.maintenanceRequeues[0].priorQueueRequestId, `qr-${b._id}`);
    assert.equal(now.maintenanceRequeues[0].by, "test-operator");
    assert.equal(now.maintenanceRequeues[0].evidence, "findPostedTraces: none");
  }
  assert.equal((await reload(QT)).batchStatus, "queued");
  assert.equal((await reload(QT)).maintenanceRequeues, undefined);

  // the freeze refuses while a queued batch remains (the rollback cannot go ahead), nothing changed
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-freeze-receipt-"));
  const fz = runFreezeScript(["--apply", "--expect-db=batch_rollback_compat_dev", `--lock-id=${lockId}`, "--from-image=sha256:a", "--to-image=sha256:b", QUIET, `--receipt=${path.join(dir, "r.json")}`]);
  assert.equal(fz.status, 3, fz.stdout + fz.stderr);
  assert.match(fz.out.refused, /1 queued batch\(es\)/);
  assert.equal(fs.existsSync(path.join(dir, "r.json")), false, "no receipt");

  // the rollback image's cron and a stale batch.process message (its consumer path) claim neither returned batch
  const o = runRollbackImage([Q1._id, Q2._id], { recoverAfterLease: false, queueFirst: false });
  for (const b of [Q1, Q2]) {
    assert.equal(o.final[b._id].status, "pending", JSON.stringify(o));
    assert.equal(o.consumer[b._id].success, false);
    assert.equal(await anyGl(b), 0);
    assert.equal(await v2Gl(b), 0);
  }
  // nor does the current code (a stale message after the release)
  await BatchDetail.collection.updateOne({ _id: QT._id }, { $set: { batchStatus: "failed", processingFailedAt: new Date() } }); // finance's decision, simulated
  await unlock(lockId);
  const cur = await job.runBatchProcessing(String(Q1._id), TENANT, {});
  assert.notEqual(cur.success, true);
  assert.equal((await reload(Q1)).batchStatus, "pending");
  assert.equal(await anyGl(Q1), 0);
});

test("proposal A does not cover work submitted through the rollback image itself: its queue endpoint queues a pending batch and processes it (closed only by the legacy fence or a gateway block, each a separate approval)", async () => {
  await settle();
  const P = await newBatch({ amounts: [1700] });
  const lockId = await lockForFreeze();
  const o = runRollbackImage([P._id], { recoverAfterLease: false });
  assert.equal(o.queue[P._id], 202, JSON.stringify(o));
  assert.equal(o.final[P._id].status, "processed", "documented gap: the earlier image processes new work submitted to it");
  assert.equal(await anyGl(P), 1);
  await unlock(lockId);
});

test("legacy fence: with the validator installed the rollback image creates, queues and claims nothing, through every path (its writes are refused by the server), and posts nothing; edits of a pending batch pass; release refuses until it is removed", async () => {
  await settle();
  const P = await newBatch({ amounts: [1800] });
  const Q = await newBatch({ amounts: [1900] });
  await BatchDetail.updateOne({ _id: Q._id, tenantId: TENANT }, { $set: { batchStatus: "queued", queuedAt: new Date() } });
  const base = ["--expect-db=batch_rollback_compat_dev", "--by=test-operator"];
  const lockId = await lockForFreeze();
  const validatorOf = async () => ((await mongoose.connection.db.listCollections({ name: "batchdetails" }).toArray())[0]?.options?.validator) ?? null;
  try {
    // refused while a batch would violate it (Q is queued), nothing changed
    const early = runMaint(["fence-legacy", "--apply", ...base, `--lock-id=${lockId}`]);
    assert.equal(early.status, 3, early.stdout + early.stderr);
    assert.equal(await validatorOf(), null);
    // the procedure: requeue, then the fence (dry run first)
    assert.equal(runMaint(["requeue-queued", "--apply", ...base, `--lock-id=${lockId}`, "--reason=rollback"]).status, 0);
    const dry = runMaint(["fence-legacy", ...base, `--lock-id=${lockId}`]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(dry.out.result.dryRun, true);
    assert.equal(await validatorOf(), null, "dry run changes nothing");
    const on = runMaint(["fence-legacy", "--apply", ...base, `--lock-id=${lockId}`]);
    assert.equal(on.status, 0, on.stdout + on.stderr);
    assert.equal(on.out.legacyFence.isFence, true);

    // the rollback image: queue endpoint, consumer path (a stale message), cron, lease recovery
    const glBefore = await GL.countDocuments({ tenantId: TENANT });
    const o = runRollbackImage([P._id, Q._id], { recoverAfterLease: true });
    for (const b of [P, Q]) {
      assert.equal(o.queue[b._id], 500, `its queue write is refused: ${JSON.stringify(o)}`);
      assert.notEqual(o.consumer[b._id].success, true);
      assert.equal(o.final[b._id].status, "pending");
      assert.equal(o.final[b._id].marker, false);
    }
    assert.equal(await GL.countDocuments({ tenantId: TENANT }), glBefore, "nothing posted");
    // any client: a new batch (no stamp) and queueing are refused by the server; a pending edit passes
    await assert.rejects(rawNewBatch(), (e) => e.code === 121);
    await assert.rejects(BatchDetail.collection.updateOne({ _id: P._id }, { $set: { batchStatus: "queued" } }), (e) => e.code === 121);
    await assert.rejects(BatchDetail.collection.updateOne({ _id: P._id }, { $set: { batchStatus: "processing_in_progress" } }), (e) => e.code === 121);
    assert.equal((await BatchDetail.collection.updateOne({ _id: P._id }, { $set: { description: "edited while fenced" } })).modifiedCount, 1);

    // release refuses while the fence is installed
    const rel = runMaint(["release", "--apply", ...base, `--lock-id=${lockId}`]);
    assert.equal(rel.status, 3, rel.stdout + rel.stderr);
    assert.equal((await reload(P)).maintenanceLockId, lockId);
    // another lock's id cannot remove it
    assert.equal(runMaint(["unfence-legacy", "--apply", ...base, "--lock-id=other-lock-01"]).status, 3);
  } finally {
    const off = runMaint(["unfence-legacy", "--apply", ...base, `--lock-id=${lockId}`]);
    assert.equal(off.status, 0, off.stdout + off.stderr);
  }
  assert.equal(await validatorOf(), null);
  await unlock(lockId);
  // after the release the current code writes again
  assert.equal((await BatchDetail.updateOne({ _id: P._id, tenantId: TENANT }, { $set: { description: "after release" } })).matchedCount, 1);
});

test("legacy fence preserves an existing validator: composed with it (both enforced), restored exactly at removal; refused, nothing changed, when the existing one is warn / moderate or already violated; the release is not blocked by a restored validator", async () => {
  await settle();
  const { EJSON } = mongoose.mongo.BSON;
  const P = await newBatch({ amounts: [2100] });
  const base = ["--expect-db=batch_rollback_compat_dev", "--by=test-operator"];
  const coll = () => mongoose.connection.db.listCollections({ name: "batchdetails" }).toArray().then((x) => x[0]?.options || {});
  const ej = (v) => EJSON.stringify(v ?? null, { relaxed: false });
  // an existing rule (fictional): tenantId required, and no description matching /forbidden/i (a regex: EJSON round trip)
  const existing = { $and: [{ $jsonSchema: { bsonType: "object", required: ["tenantId"] } }, { description: { $not: /forbidden/i } }] };
  const setExisting = (level, action) => mongoose.connection.db.command({ collMod: "batchdetails", validator: existing, validationLevel: level, validationAction: action });
  const clearValidator = () => mongoose.connection.db.command({ collMod: "batchdetails", validator: {}, validationLevel: "strict", validationAction: "error" });
  const lockId = await lockForFreeze();
  try {
    // weaker enforcement than the fence needs: refused, nothing changed
    for (const [level, action] of [["strict", "warn"], ["moderate", "error"]]) {
      await setExisting(level, action);
      const r = runMaint(["fence-legacy", "--apply", ...base, `--lock-id=${lockId}`]);
      assert.equal(r.status, 3, r.stdout + r.stderr);
      const o = await coll();
      assert.equal(ej(o.validator), ej(existing));
      assert.deepEqual([o.validationLevel, o.validationAction], [level, action]);
    }
    // a document already violating the existing rule: refused (strict enforcement would newly block its updates)
    await clearValidator();
    await BatchDetail.collection.updateOne({ _id: P._id }, { $set: { description: "Forbidden word" } });
    await setExisting("strict", "error");
    const v = runMaint(["fence-legacy", "--apply", ...base, `--lock-id=${lockId}`]);
    assert.equal(v.status, 3, v.stdout + v.stderr);
    assert.match(v.stdout + v.stderr, /already violate the existing validator/);
    await clearValidator();
    await BatchDetail.collection.updateOne({ _id: P._id }, { $unset: { description: "" } });
    await setExisting("strict", "error");

    // strict/error existing validator: composed
    const dry = runMaint(["fence-legacy", ...base, `--lock-id=${lockId}`]);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.equal(ej((await coll()).validator), ej(existing), "dry run changes nothing");
    const on = runMaint(["fence-legacy", "--apply", ...base, `--lock-id=${lockId}`]);
    assert.equal(on.status, 0, on.stdout + on.stderr);
    assert.equal(on.out.result.preservedExisting, true);
    assert.equal(on.out.legacyFence.isFence, true);
    const fenced = (await coll()).validator;
    assert.equal(ej(fenced.$and[0]), ej(existing), "the existing rule is kept as is");
    // both enforced: the existing rule, and the fence (case-insensitive statuses)
    await assert.rejects(BatchDetail.collection.updateOne({ _id: P._id }, { $set: { description: "forbidden" } }), (e) => e.code === 121);
    await assert.rejects(BatchDetail.collection.updateOne({ _id: P._id }, { $unset: { tenantId: "" } }), (e) => e.code === 121);
    for (const s of ["queued", "Queued", "PROCESSING", "processing_in_progress"]) {
      await assert.rejects(BatchDetail.collection.updateOne({ _id: P._id }, { $set: { batchStatus: s } }), (e) => e.code === 121, s);
    }
    await assert.rejects(rawNewBatch(), (e) => e.code === 121);
    // not restricted: ordinary edits of a pending batch, a soft delete, statuses outside the fence
    assert.equal((await BatchDetail.collection.updateOne({ _id: P._id }, { $set: { description: "fine" } })).modifiedCount, 1);
    assert.equal((await BatchDetail.collection.updateOne({ _id: P._id }, { $set: { isDeleted: true } })).modifiedCount, 1);
    assert.equal((await BatchDetail.collection.updateOne({ _id: P._id }, { $set: { isDeleted: false, batchStatus: "Pending" } })).modifiedCount, 1);
    assert.equal((await BatchDetail.collection.updateOne({ _id: P._id }, { $set: { batchStatus: "pending" } })).modifiedCount, 1);

    // removal restores the existing validator and its options exactly
    const off = runMaint(["unfence-legacy", "--apply", ...base, `--lock-id=${lockId}`]);
    assert.equal(off.status, 0, off.stdout + off.stderr);
    assert.equal(off.out.result.restoredExisting, true);
    const o = await coll();
    assert.equal(ej(o.validator), ej(existing));
    assert.deepEqual([o.validationLevel, o.validationAction], ["strict", "error"]);
    // the release is not blocked by a validator that is not the fence
    await unlock(lockId);
    // the existing rule still applies; the fence's does not
    await assert.rejects(BatchDetail.collection.updateOne({ _id: P._id }, { $set: { description: "forbidden" } }), (e) => e.code === 121);
    assert.equal((await BatchDetail.updateOne({ _id: P._id, tenantId: TENANT }, { $set: { description: "after release" } })).matchedCount, 1);
  } finally {
    await clearValidator();
    const m = await maint.readMaintenanceState();
    if (m.state !== "open") await unlock(m.lockId);
  }
});

test("receipts: every applied maintenance step that is done or incomplete writes one write-once, counts-only receipt; refusals and dry runs write none; an existing receipt path is refused before anything changes", async () => {
  await settle();
  const before = new Set(fs.readdirSync(maintReceiptDir));
  const fresh = () => fs.readdirSync(maintReceiptDir).filter((f) => !before.has(f)).map((f) => JSON.parse(fs.readFileSync(path.join(maintReceiptDir, f), "utf8")));
  const base = ["--expect-db=batch_rollback_compat_dev", "--by=test-operator"];
  const Q = await newBatch({ amounts: [2300] });
  await BatchDetail.updateOne({ _id: Q._id, tenantId: TENANT }, { $set: { batchStatus: "queued", queuedAt: new Date(), description: "member note: fictional" } });
  const lockId = await lockForFreeze();
  try {
    // refused (no reason): no receipt; dry run: no receipt
    assert.equal(runMaint(["requeue-queued", "--apply", ...base, `--lock-id=${lockId}`]).status, 3);
    assert.equal(runMaint(["requeue-queued", ...base, `--lock-id=${lockId}`]).status, 0);
    assert.equal(fresh().length, 0);
    // applied: one receipt, counts only
    assert.equal(runMaint(["requeue-queued", "--apply", ...base, `--lock-id=${lockId}`, "--reason=rollback"]).status, 0);
    const [r1] = fresh();
    assert.equal(r1.kind, "batch-maintenance");
    assert.equal(r1.step, "requeue-queued");
    assert.equal(r1.outcome, "done");
    assert.equal(r1.lockId, lockId);
    assert.equal(r1.result.returned, 1);
    assert.doesNotMatch(JSON.stringify(r1), /fictional|member note/);
    // an existing receipt path: refused (exit 2) before anything changes
    const fixed = path.join(maintReceiptDir, "fixed.json");
    fs.writeFileSync(fixed, "{}\n");
    const g0 = (await maint.readMaintenanceState()).version;
    const dup = runMaint(["reconcile", "--apply", ...base, `--lock-id=${lockId}`, `--receipt=${fixed}`]);
    assert.equal(dup.status, 2, dup.stdout + dup.stderr);
    assert.equal((await maint.readMaintenanceState()).version, g0);
    assert.equal(fs.readFileSync(fixed, "utf8"), "{}\n");
    // reconcile applied: a receipt with the digest
    const rec = runMaint(["reconcile", "--apply", ...base, `--lock-id=${lockId}`]);
    assert.ok([0, 4].includes(rec.status), rec.stdout + rec.stderr);
    const r2 = fresh().find((x) => x.step === "reconcile");
    assert.ok(r2 && r2.result.digest, JSON.stringify(r2));
  } finally {
    const m = await maint.readMaintenanceState();
    if (m.state !== "open") await unlock(m.lockId);
  }
});
