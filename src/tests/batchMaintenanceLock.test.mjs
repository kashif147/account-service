// Batch maintenance lock and single shutdown coordinator (owner 2026-12-30). Throwaway single-node replica set,
// fictional data, no broker. Covers: the fence on every write API; creation, queueing and claims atomically
// refused once maintenance begins, including requests already in flight and concurrent storms; every worker and
// write path; the drain acknowledgement and the database evidence; the lock held across a restart (a fresh
// process); crashes and concurrency at every transition; uncertain commit outcomes reconciled; the coordinator's
// order, drain and timeout; a real SIGTERM to the real service entry point (mid-batch, idle, drain timeout).
// Run: npm run test:node -- src/tests/batchMaintenanceLock.test.mjs
import test, { after, beforeEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import http from "node:http";
import { seedBatchDetail } from "./helpers/seedBatchDetail.mjs";

// stub profile-service (member lookups of add-profile / resolve-exception): every asked number is one fictional member
const profileSvc = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const asked = (JSON.parse(body || "{}").membershipNumbers || [])[0] || "MLX1";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ _id: "0000000000000000000000a1", membershipNumber: asked, personalInfo: { forename: "Alex", surname: "Example" }, contactInfo: {}, professionalDetails: {}, preferences: {} }] }));
  });
});
await new Promise((r) => profileSvc.listen(0, "127.0.0.1", r));
after(() => profileSvc.close());

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { mongoose, models, stop, uri: dbUrl } = await startLedgerDb("batch_maintenance_lock_test");
// after the helper (it points PROFILE_SERVICE_URL at an unresolvable host): the stub above
process.env.PROFILE_SERVICE_URL = `http://127.0.0.1:${profileSvc.address().port}`;
const { default: BatchDetail, ensureBatchIdempotencyIndex } = await import("../models/batch.detail.model.js");
const { default: BatchMaintenanceGuard, MAINTENANCE_GUARD_ID } = await import("../models/batchMaintenanceGuard.model.js");
const { default: BatchPaymentPosting } = await import("../models/batchPaymentPosting.model.js");
const maint = await import("../services/batch.maintenance.service.js");
const job = await import("../services/batch.process.job.service.js");
const rec = await import("../services/batch.guardedRecovery.service.js");
const cron = await import("../services/batch.processing.cron.service.js");
const ctl = await import("../controllers/batch.detail.controller.js");
const coord = await import("../services/shutdown.coordinator.js");
const { publisher } = await import("../rabbitMQ/index.js");
after(stop);

const { GL } = models;
const BATCH_TYPE = BatchDetail.schema.path("type").enumValues[0];
const oid = () => new mongoose.Types.ObjectId();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const published = [];
publisher.publish = async (type, data) => { published.push({ type, data }); return { success: true, eventId: "test" }; };
await ensureBatchIdempotencyIndex();
let seq = 0;

async function newBatch({ amounts = [1000, 2000, 3000], status = "queued", extra = {} } = {}) {
  seq += 1;
  return seedBatchDetail(BatchDetail, {
    tenantId: TENANT,
    type: BATCH_TYPE,
    referenceNumber: `ML-REF-${seq}`,
    description: `Maintenance lock batch ${seq}`,
    batchDate: new Date("2026-06-01T00:00:00Z"),
    paymentDate: new Date("2026-06-01T00:00:00Z"),
    createdBy: "fictional-staff",
    batchStatus: status,
    batchPayments: amounts.map((a, i) => ({
      profileId: oid(),
      membershipNumber: `MLM${seq}-${i + 1}`,
      fullName: "Fictional Member",
      fileRow: { membershipNumber: `MLM${seq}-${i + 1}`, valueForPeriodSelected: a, rowIndex: i + 1 },
    })),
    ...extra,
  });
}
const raw = (b) => BatchDetail.collection.findOne({ _id: new mongoose.Types.ObjectId(String(b._id ?? b)) });
const glOf = (b) => GL.countDocuments({ tenantId: TENANT, docNo: { $regex: `^batch-v2-${b._id}-` } });
const makeDue = (b) => BatchDetail.collection.updateOne({ _id: b._id }, { $set: { recoveryNotBefore: new Date(Date.now() - 1000) } });
const guard = () => BatchMaintenanceGuard.collection.findOne({ _id: MAINTENANCE_GUARD_ID });
async function assertStatesMatchLedger(b, expected) {
  const postings = await BatchPaymentPosting.find({ tenantId: TENANT, batchDetailId: String(b._id) }).lean();
  const entries = await GL.find({ tenantId: TENANT, docNo: { $regex: `^batch-v2-${b._id}-` } }).select("docNo").lean();
  assert.equal(entries.length, expected, "ledger entries");
  assert.equal(postings.filter((p) => p.state === "posted").length, expected, "posting states");
  assert.deepEqual(new Set(entries.map((e) => e.docNo)), new Set(postings.map((p) => p.docNo)), "ledger entries = posting states");
  assert.equal(new Set(entries.map((e) => e.docNo)).size, entries.length, "no payment posted twice");
}
async function noOpenTransactions() {
  const ops = await mongoose.connection.db.admin().command({ currentOp: 1, $all: true, "transaction.parameters.txnNumber": { $exists: true } }).catch(() => ({ inprog: [] }));
  return (ops.inprog || []).length === 0;
}
async function abortOrphanTransactions() {
  const admin = mongoose.connection.db.admin();
  const ops = await admin.command({ currentOp: 1, $all: true, "transaction.parameters.txnNumber": { $exists: true } }).catch(() => ({ inprog: [] }));
  for (const op of ops.inprog || []) if (op.lsid?.id) await admin.command({ killSessions: [{ id: op.lsid.id }] }).catch(() => {});
}

// controller calls with a CRM finance caller, through the route wrapper (503 while maintenance is not open)
function call(handler, { params = {}, body = {} } = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      headersSent: false,
      status(c) { this.statusCode = c; return this; },
      json(payload) { this.headersSent = true; resolve({ status: this.statusCode, body: payload }); return this; },
    };
    const req = { params, body, query: {}, headers: {}, tenantId: TENANT, ctx: { tenantId: TENANT }, user: { userType: "CRM", userId: "fictional-finance", tenantId: TENANT } };
    Promise.resolve(maint.batchWriteRoute(handler)(req, res, reject)).catch(reject);
  });
}
const createBody = (ref, key) => ({ type: BATCH_TYPE, bank: "Fictional Bank", batchDate: "2026-06-01", paymentDate: "2026-06-01", referenceNumber: ref, idempotencyKey: key, confirmPossibleDuplicate: "true" });
const create = (ref, key) => call(ctl.createBatchDetail, { body: createBody(ref, key) });
const queue = (b) => call(ctl.processBatchDetail, { params: { batchDetailId: String(b._id) } });

let lockSeq = 0;
const nextLock = () => `lock-test-${++lockSeq}`;
// proposal B: a locked guard is released after a recorded reconciliation (its findings, if any, reviewed by digest)
const { reconcileBeforeRelease } = await import("../services/batch.releaseReconciliation.service.js");
async function releaseReconciled(lockId) {
  const m = await maint.readMaintenanceState();
  if (m.state === "locked") {
    const r = await reconcileBeforeRelease({ lockId, by: "test", apply: true });
    return maint.releaseLock({ lockId, by: "test", findingsReviewedBy: "test", findingsDigest: r.digest });
  }
  return maint.releaseLock({ lockId, by: "test" });
}
async function openAgain() {
  const m = await maint.readMaintenanceState();
  if (!m.open) {
    if (m.lockId) await releaseReconciled(m.lockId);
    else await BatchMaintenanceGuard.collection.updateOne({ _id: MAINTENANCE_GUARD_ID }, { $set: { state: "open", lockId: null } });
  }
}

beforeEach(async () => {
  maint.setEntryGuardFaultForTests(null);
  job.resetBatchShutdown();
  await BatchMaintenanceGuard.collection.deleteMany({});
  await BatchDetail.collection.deleteMany({});
  await BatchPaymentPosting.deleteMany({ tenantId: TENANT });
  await GL.deleteMany({ tenantId: TENANT });
  published.length = 0;
});

// ---------------------------------------------------------------------------------------------------------------
test("fence: no write API of the model applies to a stamped batch; the same calls apply to an unstamped one", async () => {
  const ops = [
    ["updateOne", (id) => BatchDetail.updateOne({ _id: id }, { $set: { comments: "x" } }), (r) => r.matchedCount],
    ["updateMany", (id) => BatchDetail.updateMany({ _id: id }, { $set: { comments: "x" } }), (r) => r.matchedCount],
    ["findOneAndUpdate", (id) => BatchDetail.findOneAndUpdate({ _id: id }, { $set: { comments: "x" } }, { new: true }), (r) => (r ? 1 : 0)],
    ["findByIdAndUpdate", (id) => BatchDetail.findByIdAndUpdate(id, { $set: { comments: "x" } }, { new: true }), (r) => (r ? 1 : 0)],
    ["findOneAndReplace", async (id) => { const d = await raw(id); const { _id, ...rest } = d; return BatchDetail.findOneAndReplace({ _id: id }, { ...rest, comments: "x" }); }, (r) => (r ? 1 : 0)],
    ["replaceOne", async (id) => { const d = await raw(id); const { _id, ...rest } = d; return BatchDetail.replaceOne({ _id: id }, { ...rest, comments: "x" }); }, (r) => r.matchedCount],
    ["save (modified)", async (id) => { const d = await BatchDetail.findById(id); d.comments = "x"; try { await d.save(); return 1; } catch (e) { if (e.name === "DocumentNotFoundError") return 0; throw e; } }, (r) => r],
    ["document updateOne", async (id) => { const d = await BatchDetail.findById(id); return d.updateOne({ $set: { comments: "x" } }); }, (r) => r.matchedCount],
    ["findOneAndDelete", (id) => BatchDetail.findOneAndDelete({ _id: id }), (r) => (r ? 1 : 0)],
    ["deleteOne", (id) => BatchDetail.deleteOne({ _id: id }), (r) => r.deletedCount],
    ["deleteMany", (id) => BatchDetail.deleteMany({ _id: id }), (r) => r.deletedCount],
    ["document deleteOne", async (id) => { const d = await BatchDetail.findById(id); return d.deleteOne(); }, (r) => (r?.deletedCount ?? 1)],
  ];
  for (const [name, op, applied] of ops) {
    const stamped = await newBatch({ status: "pending" });
    await BatchDetail.collection.updateOne({ _id: stamped._id }, { $set: { maintenanceLockId: "lock-fence" } });
    const before = await raw(stamped);
    assert.equal(applied(await op(stamped._id)), 0, `${name}: nothing applied to a stamped batch`);
    assert.deepEqual(await raw(stamped), before, `${name}: stamped batch unchanged`);
    const plain = await newBatch({ status: "pending" });
    assert.equal(applied(await op(plain._id)), 1, `${name}: applies to an unstamped batch (control)`);
  }
  // an unmodified save writes nothing either way
  const s = await newBatch({ status: "pending" });
  await BatchDetail.collection.updateOne({ _id: s._id }, { $set: { maintenanceLockId: "lock-fence" } });
  const before = await raw(s);
  await (await BatchDetail.findById(s._id)).save();
  assert.deepEqual(await raw(s), before);
  // paths that would bypass the fence or the guard are refused
  await assert.rejects(() => BatchDetail.bulkWrite([{ updateOne: { filter: { _id: s._id }, update: { $set: { comments: "x" } } } }]), /bulkWrite is not allowed/);
  await assert.rejects(() => BatchDetail.insertMany([{ tenantId: TENANT, type: BATCH_TYPE, referenceNumber: "X", batchDate: new Date(), paymentDate: new Date(), createdBy: "x" }]), /insertMany is not allowed/);
  await assert.rejects(() => BatchDetail.create({ tenantId: TENANT, type: BATCH_TYPE, referenceNumber: "X", batchDate: new Date(), paymentDate: new Date(), createdBy: "x" }), /only inside the batch maintenance guard/);
  await assert.rejects(() => new BatchDetail({ tenantId: TENANT, type: BATCH_TYPE, referenceNumber: "X", batchDate: new Date(), paymentDate: new Date(), createdBy: "x" }).save(), /only inside the batch maintenance guard/);
});

test("guard: absent = open, created by the first guarded entry (never at startup); unreadable = not open", async () => {
  assert.equal(await guard(), null);
  assert.deepEqual(await maint.readMaintenanceState(), { state: "open", open: true, lockId: null, absent: true });
  const r = await create("ML-ABSENT", "key-absent-0001");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const g = await guard();
  assert.equal(g.state, "open");
  assert.equal(g.entrySeq, 1);
  // a read failure is not open (fail closed)
  const realFindOne = BatchMaintenanceGuard.collection.findOne;
  BatchMaintenanceGuard.collection.findOne = async () => { throw new Error("connection reset"); };
  try {
    const m = await maint.readMaintenanceState();
    assert.equal(m.open, false);
    assert.equal(m.state, "unreadable");
    const q2 = await create("ML-UNREADABLE", "key-unreadable-01");
    assert.equal(q2.status, 503);
    assert.equal(q2.body.code, "BATCH_MAINTENANCE");
  } finally {
    BatchMaintenanceGuard.collection.findOne = realFindOne;
  }
  assert.equal(await BatchDetail.collection.countDocuments({ referenceNumber: "ML-UNREADABLE" }), 0);
});

// ---------------------------------------------------------------------------------------------------------------
test("creation: refused once maintenance has begun; an entry in flight across the transition commits before it or not at all; a storm leaves exactly the batches that were answered as created", async () => {
  const lockId = nextLock();
  assert.equal((await maint.beginDrain({ lockId, by: "test" })).ok, true);
  const r = await create("ML-AFTER", "key-after-000001");
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "BATCH_MAINTENANCE");
  assert.equal(await BatchDetail.collection.countDocuments({}), 0);
  await openAgain();

  // in flight: the entry has taken the guard and is paused inside its transaction when the drain begins
  for (let round = 0; round < 3; round += 1) {
    let release;
    const paused = new Promise((r2) => (release = r2));
    let entered;
    const inside = new Promise((r2) => (entered = r2));
    const entry = maint.withBatchEntryGuard(async (session) => {
      const [b] = await BatchDetail.create([{ tenantId: TENANT, type: BATCH_TYPE, referenceNumber: `ML-INFLIGHT-${round}`, batchDate: new Date(), paymentDate: new Date(), createdBy: "x" }], { session });
      entered();
      await paused;
      return b;
    }).then((b) => ({ ok: true, b }), (e) => ({ ok: false, e }));
    await inside;
    const l2 = nextLock();
    const drain = maint.beginDrain({ lockId: l2, by: "test" });
    await sleep(150);
    release();
    const [out, d] = await Promise.all([entry, drain]);
    assert.equal(d.ok, true, "the drain begins");
    const exists = (await BatchDetail.collection.countDocuments({ referenceNumber: `ML-INFLIGHT-${round}` })) === 1;
    if (out.ok) {
      assert.equal(exists, true, "answered as created: it exists");
      const g = await guard();
      assert.equal(g.entrySeq >= 1, true, "and it took the guard before the transition");
    } else {
      assert.ok(out.e instanceof maint.BatchMaintenanceError, `refused as maintenance: ${out.e?.message}`);
      assert.equal(exists, false, "refused: nothing created");
    }
    // whatever the interleaving, nothing is created after the drain has begun
    assert.equal((await create(`ML-POST-${round}`, `key-post-drain-${round}`)).status, 503);
    await openAgain();
  }

  // storm: 30 concurrent creates, the drain begins in the middle
  const results = [];
  const storm = Array.from({ length: 30 }, (_, i) => (async () => {
    await sleep(i * 3);
    const out = await create(`ML-STORM-${i}`, `key-storm-${String(i).padStart(6, "0")}`);
    results.push([i, out]);
  })());
  await sleep(40);
  const drained = await maint.beginDrain({ lockId: nextLock(), by: "test" });
  assert.equal(drained.ok, true);
  await Promise.all(storm);
  for (const [i, out] of results) {
    const n = await BatchDetail.collection.countDocuments({ referenceNumber: `ML-STORM-${i}` });
    if (out.status === 201) assert.equal(n, 1, `storm ${i}: created exists`);
    else {
      assert.equal(out.status, 503, `storm ${i}: ${out.status} ${JSON.stringify(out.body)}`);
      assert.equal(out.body.code, "BATCH_MAINTENANCE");
      assert.equal(n, 0, `storm ${i}: refused, nothing created`);
    }
  }
  assert.ok(results.some(([, o]) => o.status === 503), "some were refused (the drain landed mid-storm)");
  const after = await Promise.all([1, 2, 3, 4, 5].map((n) => create(`ML-LATE-${n}`, `key-late-${String(n).padStart(6, "0")}`)));
  assert.deepEqual(after.map((o) => o.status), [503, 503, 503, 503, 503]);
});

test("queueing: refused once maintenance has begun (the batch stays pending); in flight and storm: every 202 is queued once by its own request, every 503 left the batch pending", async () => {
  const b0 = await newBatch({ status: "pending" });
  await maint.beginDrain({ lockId: nextLock(), by: "test" });
  const r = await queue(b0);
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "BATCH_MAINTENANCE");
  assert.equal((await raw(b0)).batchStatus, "pending");
  await openAgain();

  const batches = await Promise.all(Array.from({ length: 20 }, () => newBatch({ status: "pending" })));
  const results = [];
  const storm = batches.map((b, i) => (async () => {
    await sleep(i * 4);
    results.push([b, await queue(b)]);
  })());
  await sleep(35);
  assert.equal((await maint.beginDrain({ lockId: nextLock(), by: "test" })).ok, true);
  await Promise.all(storm);
  for (const [b, out] of results) {
    const d = await raw(b);
    if (out.status === 202) {
      assert.equal(d.batchStatus, "queued");
      assert.ok(d.queueRequestId, "queued by a request token");
    } else {
      assert.equal(out.status, 503, JSON.stringify(out.body));
      assert.equal(d.batchStatus, "pending");
      assert.equal(d.queueRequestId ?? null, null);
    }
  }
  assert.ok(results.some(([, o]) => o.status === 503));
  assert.ok(results.some(([, o]) => o.status === 202));
});

// ---------------------------------------------------------------------------------------------------------------
test("workers: while draining the cron classifies and claims nothing (queued, due retry and a stale batch untouched) and acknowledges; the consumer path claims nothing (BATCH_MAINTENANCE, stays queued)", async () => {
  const queued = await newBatch();
  const due = await newBatch({ status: "processing_in_progress", extra: { postingProtocol: 2, recoveryState: "pending", recoveryAttempts: 1, recoveryNotBefore: new Date(Date.now() - 1000), processingClaimId: "recovery-x" } });
  const stale = await newBatch({ status: "processing_in_progress", extra: { postingProtocol: 2, processingClaimId: "old", processingProgressAt: new Date(Date.now() - 3600_000), processingStartedAt: new Date(Date.now() - 3600_000) } });
  const lockId = nextLock();
  await maint.beginDrain({ lockId, by: "test" });
  const before = await Promise.all([queued, due, stale].map(raw));
  await cron.tick();
  assert.deepEqual(await Promise.all([queued, due, stale].map(raw)), before, "nothing touched by the cron");
  const g = await guard();
  const acks = Object.values(g.acks || {});
  assert.equal(acks.length, 1);
  assert.equal(acks[0].lockId, lockId);
  assert.equal(acks[0].running, false);
  const viaConsumer = await job.runBatchProcessing(String(queued._id), TENANT, {});
  assert.equal(viaConsumer.code, "BATCH_MAINTENANCE");
  assert.equal((await raw(queued)).batchStatus, "queued");
  assert.equal(await glOf(queued), 0);
  // after the release the same workers proceed (control)
  await releaseReconciled(lockId);
  const run = await job.runBatchProcessing(String(queued._id), TENANT, {});
  assert.equal(run.success, true, JSON.stringify(run));
  await assertStatesMatchLedger(queued, 3);
});

test("drain: a running batch stops at its next payment boundary (no transaction open); the acknowledgement reports it running until it stopped; the lock needs that evidence; the retry waits until the release, then completes every payment once", async () => {
  const b = await newBatch({ amounts: [1000, 2000, 3000, 4000, 5000] });
  const lockId = nextLock();
  const realCreate = GL.create.bind(GL);
  let n = 0;
  let ackWhileRunning = null;
  let lockWhileRunning = null;
  GL.create = async (...a) => {
    const out = await realCreate(...a);
    n += 1;
    if (n === 2) {
      await maint.beginDrain({ lockId, by: "test" });
      await maint.acknowledgeMaintenance({ lockId });
      ackWhileRunning = Object.values((await guard()).acks)[0].running;
      lockWhileRunning = await maint.lockAfterDrain({ lockId, by: "test" });
    }
    return out;
  };
  let run;
  try {
    run = await job.runBatchProcessing(String(b._id), TENANT, {});
  } finally {
    GL.create = realCreate;
  }
  assert.equal(ackWhileRunning, true, "acknowledged as running");
  assert.equal(lockWhileRunning.ok, false, "no lock while it runs");
  assert.match(lockWhileRunning.reason, /still running/);
  assert.equal(run.recoveryScheduled, true, JSON.stringify(run));
  assert.match(run.message, /batch maintenance/);
  assert.equal(await noOpenTransactions(), true);
  await assertStatesMatchLedger(b, 2);
  const w = await raw(b);
  assert.equal(w.batchStatus, "processing_in_progress");
  assert.equal(w.recoveryState, "pending");
  // the retry is due but not claimed while maintenance holds
  await makeDue(b);
  await cron.tick();
  assert.equal((await raw(b)).recoveryState, "pending");
  assert.equal(Object.values((await guard()).acks)[0].running, false, "acknowledged as stopped");
  const locked = await maint.lockAfterDrain({ lockId, by: "test" });
  assert.equal(locked.ok, true, JSON.stringify(locked));
  assert.equal(locked.stamped, 1);
  await cron.tick();
  assert.equal((await raw(b)).recoveryState, "pending");
  await assertStatesMatchLedger(b, 2);
  // release: the retry runs and completes the batch with every payment exactly once
  await releaseReconciled(lockId);
  await makeDue(b);
  await cron.tick();
  assert.equal((await raw(b)).batchStatus, "processed");
  await assertStatesMatchLedger(b, 5);
});

test("lock: refused without an acknowledgement, and even with serviceDownConfirmed while the database shows progress inside the lease or an import in progress; then every batch is stamped and every write path refuses", async () => {
  const lockId = nextLock();
  const pending = await newBatch({ status: "pending" });
  const queued = await newBatch();
  const live = await newBatch({ status: "processing_in_progress", extra: { postingProtocol: 2, processingClaimId: "live-elsewhere", processingProgressAt: new Date() } });
  const importing = await newBatch({ status: "pending", extra: { fileImportStatus: "importing", fileImportStartedAt: new Date() } });
  await maint.beginDrain({ lockId, by: "test" });
  let r = await maint.lockAfterDrain({ lockId, by: "test" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no service instance has acknowledged/);
  await maint.acknowledgeMaintenance({ lockId, running: false });
  r = await maint.lockAfterDrain({ lockId, by: "test" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /1 batch\(es\) with progress inside the lease, 1 import/);
  r = await maint.lockAfterDrain({ lockId, by: "test", serviceDownConfirmed: true });
  assert.equal(r.ok, false, "the database evidence is required even when the service is reported down");
  assert.equal(await BatchDetail.collection.countDocuments({ maintenanceLockId: { $ne: null } }), 0, "nothing stamped while refused");
  await BatchDetail.collection.updateOne({ _id: live._id }, { $set: { processingProgressAt: new Date(Date.now() - 3600_000) } });
  await BatchDetail.collection.updateOne({ _id: importing._id }, { $set: { fileImportStartedAt: new Date(Date.now() - 3600_000) } });
  r = await maint.lockAfterDrain({ lockId, by: "test" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.stamped, 4);
  assert.equal((await guard()).state, "locked");

  // every write route answers 503 and changes nothing
  const snapshot = await BatchDetail.collection.find({}).sort({ _id: 1 }).toArray();
  for (const [name, h, opts] of [
    ["create", ctl.createBatchDetail, { body: createBody("ML-LOCKED", "key-locked-00001") }],
    ["queue", ctl.processBatchDetail, { params: { batchDetailId: String(pending._id) } }],
    ["add-profile", ctl.addPaymentToBatch, { params: { batchDetailId: String(pending._id) }, body: { membershipNumber: "MLX1", amountCents: 1000, idempotencyKey: "key-locked-add-1" } }],
    ["exclude", ctl.excludeBatchPaymentsToExceptions, { params: { batchDetailId: String(pending._id) }, body: { paymentIds: [] } }],
    ["resolve", ctl.resolveBatchException, { params: { batchDetailId: String(pending._id) }, body: {} }],
    ["reset", ctl.resetBatchValidation, { params: { batchDetailId: String(pending._id) }, body: { reason: "x" } }],
    ["delete", ctl.deleteBatchDetail, { params: { batchDetailId: String(pending._id) } }],
  ]) {
    const out = await call(h, opts);
    assert.equal(out.status, 503, `${name}: ${JSON.stringify(out.body)}`);
    assert.equal(out.body.code, "BATCH_MAINTENANCE");
  }
  // a request that passed the route check before the lock (the handler without the wrapper) changes nothing
  const direct = await new Promise((resolve, reject) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(p) { resolve({ status: this.statusCode, body: p }); return this; } };
    const req = { params: { batchDetailId: String(pending._id) }, body: {}, query: {}, headers: {}, tenantId: TENANT, ctx: { tenantId: TENANT }, user: { userType: "CRM", userId: "x", tenantId: TENANT } };
    Promise.resolve(ctl.processBatchDetail(req, res)).catch(reject);
  });
  assert.equal(direct.status, 503, JSON.stringify(direct.body));
  // a worker that never saw the drain (an alreadyClaimed run on the stamped batch) posts nothing
  await BatchDetail.collection.updateOne({ _id: queued._id }, { $set: { batchStatus: "processing_in_progress", processingClaimId: "stale-worker" } });
  const stale = await job.runBatchProcessing(String(queued._id), TENANT, { alreadyClaimed: true, claimId: "stale-worker" });
  assert.equal(stale.success, false);
  assert.equal(await glOf(queued), 0, "a stale worker posts nothing on a stamped batch");
  const after = await BatchDetail.collection.find({}).sort({ _id: 1 }).toArray();
  for (let i = 0; i < snapshot.length; i += 1) {
    if (String(after[i]._id) === String(queued._id)) continue; // changed by the test itself (raw driver)
    assert.deepEqual(after[i], snapshot[i], "no batch changed by any write path");
  }
  assert.equal(await BatchDetail.collection.countDocuments({ referenceNumber: "ML-LOCKED" }), 0);
});

test("a handler reached past the route check (no wrapper) on a stamped batch answers BATCH_MAINTENANCE and changes nothing: create, queue, add-profile, exclude, resolve, reset, delete", async () => {
  const P = await newBatch({ status: "pending", extra: { batchExceptions: [{ fileRow: { membershipNumber: "EXC-1", valueForPeriodSelected: 900, rowIndex: 9 } }] } });
  const VF = await newBatch({ status: "validation_failed", extra: { validationFailedAt: new Date(), validationFailureCode: "BATCH_PAYMENT_IDS_INVALID" } });
  const lockId = nextLock();
  await maint.beginDrain({ lockId, by: "test" });
  assert.equal((await maint.lockAfterDrain({ lockId, by: "test", serviceDownConfirmed: true })).ok, true);
  const direct = (handler, { params = {}, body = {} } = {}) => new Promise((resolve, reject) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(p) { resolve({ status: this.statusCode, body: p }); return this; } };
    const req = { params, body, query: {}, headers: {}, tenantId: TENANT, ctx: { tenantId: TENANT }, user: { userType: "CRM", userId: "fictional-finance", tenantId: TENANT } };
    Promise.resolve(handler(req, res)).catch(reject);
  });
  const id = String(P._id);
  const before = await BatchDetail.collection.find({}).sort({ _id: 1 }).toArray();
  for (const [name, h, opts] of [
    ["create", ctl.createBatchDetail, { body: createBody("ML-DIRECT", "key-direct-000001") }],
    ["queue", ctl.processBatchDetail, { params: { batchDetailId: id } }],
    ["add-profile", ctl.addPaymentToBatch, { params: { batchDetailId: id }, body: { membershipNumber: "MLX1", memberName: "Alex Example", badgeReferenceNumber: P.referenceNumber, amountCents: 1000, idempotencyKey: "key-direct-add-01" } }],
    ["exclude", ctl.excludeBatchPaymentsToExceptions, { params: { batchDetailId: id }, body: { paymentEntryIds: [String(P.batchPayments[0]._id)] } }],
    ["resolve", ctl.resolveBatchException, { params: { batchDetailId: id }, body: { membershipNumber: "MLX1", exceptionMembershipNumber: "EXC-1" } }],
    ["reset", ctl.resetBatchValidation, { params: { batchDetailId: String(VF._id) }, body: { reason: "ids corrected" } }],
    ["delete", ctl.deleteBatchDetail, { params: { batchDetailId: id } }],
  ]) {
    const out = await direct(h, opts);
    assert.equal(out.status, 503, `${name}: ${out.status} ${JSON.stringify(out.body)}`);
    assert.equal(out.body.code, "BATCH_MAINTENANCE", name);
  }
  assert.deepEqual(await BatchDetail.collection.find({}).sort({ _id: 1 }).toArray(), before, "no batch changed, none created");
  await releaseReconciled(lockId);
});

test("acknowledgement: a write request counts as running from before its guard read, so a request that read open just before the drain began is never missed", async () => {
  const realFindOne = BatchMaintenanceGuard.collection.findOne.bind(BatchMaintenanceGuard.collection);
  let release;
  const gate = new Promise((r) => (release = r));
  let paused = false;
  let reachedRead;
  const atRead = new Promise((r) => (reachedRead = r));
  BatchMaintenanceGuard.collection.findOne = async (...a) => {
    if (!paused) {
      paused = true;
      reachedRead();
      await gate; // the request's guard read, held until after the drain began and the acknowledgement was taken
      return null; // what it read before the drain: absent = open
    }
    return realFindOne(...a);
  };
  let pending;
  try {
    pending = create("ML-ACK-GAP", "key-ack-gap-00001");
    await atRead;
    const lockId = nextLock();
    assert.equal((await maint.beginDrain({ lockId, by: "test" })).ok, true);
    await maint.acknowledgeMaintenance({ lockId });
    assert.equal(Object.values((await guard()).acks)[0].running, true, "the request in its guard read is counted");
    assert.equal((await maint.lockAfterDrain({ lockId, by: "test" })).ok, false);
    release();
    const out = await pending;
    assert.equal(out.status, 503, "its creation is refused by the guard");
    // the count drops when the handler has finished (after its response was sent)
    for (let i = 0; i < 100 && maint.inFlightBatchWrites() > 0; i += 1) await sleep(10);
    assert.equal(maint.inFlightBatchWrites(), 0);
    await maint.acknowledgeMaintenance({ lockId });
    assert.equal(Object.values((await guard()).acks)[0].running, false);
    assert.equal(await BatchDetail.collection.countDocuments({ referenceNumber: "ML-ACK-GAP" }), 0);
  } finally {
    BatchMaintenanceGuard.collection.findOne = realFindOne;
    release?.();
  }
});

test("guard creation race: concurrent first-ever entries all succeed (the one whose upsert collides runs again)", async () => {
  const outs = await Promise.all(Array.from({ length: 8 }, (_, i) => create(`ML-FIRST-${i}`, `key-first-${String(i).padStart(7, "0")}`)));
  assert.deepEqual(outs.map((o) => o.status), Array(8).fill(201), JSON.stringify(outs.map((o) => [o.status, o.body?.code])));
  assert.equal((await guard()).entrySeq, 8);
});

test("proposal B: a locked guard is released only after a recorded reconciliation; findings in the lock's window block it until reviewed by their exact digest; a later guard change needs a new one; refused while fenced", async () => {
  const { fenceLegacy, unfenceLegacy } = await import("../services/batch.legacyFence.service.js");
  await openAgain();
  const P = await newBatch({ status: "pending" });
  const lockId = nextLock();
  await maint.beginDrain({ lockId, by: "test" });
  assert.equal((await maint.lockAfterDrain({ lockId, by: "test", serviceDownConfirmed: true })).ok, true);
  await sleep(20); // the window starts at the lock

  // no reconciliation recorded: refused
  let r = await maint.releaseLock({ lockId, by: "test" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no release reconciliation recorded/);
  // a dry run records nothing
  const dry = await reconcileBeforeRelease({ lockId, by: "test" });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.equal((await maint.releaseLock({ lockId, by: "test" })).ok, false);
  // passing and recorded
  const pass = await reconcileBeforeRelease({ lockId, by: "test", apply: true });
  assert.equal(pass.ok, true);
  // a guard change after it (fence on and off): stale, refused until reconciled again
  assert.equal((await fenceLegacy({ lockId, by: "test", apply: true })).ok, true);
  assert.match((await reconcileBeforeRelease({ lockId, by: "test", apply: true })).refused, /legacy fence is installed/, "refused while fenced");
  assert.equal((await unfenceLegacy({ lockId, by: "test", apply: true })).ok, true);
  r = await maint.releaseLock({ lockId, by: "test" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /changed after the reconciliation/);

  // work by something that ignored the lock: a batch created unstamped and a batch ledger entry in the window
  await BatchDetail.collection.insertOne({ tenantId: TENANT, type: BATCH_TYPE, referenceNumber: "ML-LEGACY-NEW", batchStatus: "pending", isDeleted: false, batchPayments: [], createdAt: new Date(), updatedAt: new Date() });
  await GL.collection.insertOne({ tenantId: TENANT, docNo: `batch-legacy-${Date.now()}`, docType: "Receipt", memo: "fictional", entries: [], createdAt: new Date(), updatedAt: new Date() });
  const fail = await reconcileBeforeRelease({ lockId, by: "test", apply: true });
  assert.equal(fail.ok, false);
  assert.equal(fail.findings.createdSince, 1);
  assert.equal(fail.findings.notStamped, 1);
  assert.equal(fail.findings.batchLedgerSince, 1);
  r = await maint.releaseLock({ lockId, by: "test" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /finance reviewed/);
  assert.equal((await maint.releaseLock({ lockId, by: "test", findingsReviewedBy: "fictional-finance", findingsDigest: "0000000000000000" })).ok, false, "a review of other findings does not count");
  assert.equal((await BatchDetail.collection.findOne({ _id: P._id })).maintenanceLockId, lockId, "nothing released");
  r = await maint.releaseLock({ lockId, by: "test", findingsReviewedBy: "fictional-finance", findingsDigest: fail.digest });
  assert.equal(r.ok, true);
  const last = (await guard()).history.at(-1);
  assert.equal(last.to, "open");
  assert.equal(last.findingsReviewedBy, "fictional-finance");
  assert.equal(last.findingsDigest, fail.digest);
});

test("proposal B: an unreadable guard at a payment boundary is read again (about 1 s) before the batch stops: a transient failure does not stop it; a persistent one stops it (fail closed); draining stops at once without re-reads", async () => {
  await openAgain();
  process.env.BATCH_GUARD_REREAD_DELAYS_MS = "10,10";
  const realFindOne = BatchMaintenanceGuard.collection.findOne;
  let failures = 0;
  BatchMaintenanceGuard.collection.findOne = function (...a) {
    if (failures > 0) { failures -= 1; return Promise.reject(new Error("fictional transient read failure")); }
    return realFindOne.apply(this, a);
  };
  try {
    // unit: transient, persistent, draining
    failures = 1;
    let m = await maint.readMaintenanceStateAtBoundary();
    assert.equal(m.open, true);
    assert.deepEqual(m.rereads, ["open"]);
    failures = 5;
    const slept = [];
    m = await maint.readMaintenanceStateAtBoundary({ delaysMs: [250, 750], sleep: async (ms) => slept.push(ms) });
    assert.equal(m.open, false);
    assert.deepEqual(m.rereads, ["unreadable", "unreadable"]);
    assert.deepEqual(slept, [250, 750], "about 1 s in all");
    failures = 0;
    const lockId = nextLock();
    await maint.beginDrain({ lockId, by: "test" });
    slept.length = 0;
    m = await maint.readMaintenanceStateAtBoundary({ sleep: async (ms) => slept.push(ms) });
    assert.equal(m.state, "draining");
    assert.equal(m.rereads, undefined);
    assert.equal(slept.length, 0);
    await releaseReconciled(lockId);

    // the job: one transient failure at the second payment's boundary; the batch completes, every payment once
    const b = await newBatch({ amounts: [1100, 1200, 1300] });
    const realCreate = GL.create;
    let n = 0;
    GL.create = async (...x) => { const out = await realCreate(...x); n += 1; if (n === 1) failures = 1; return out; };
    let run;
    try { run = await job.runBatchProcessing(String(b._id), TENANT, {}); } finally { GL.create = realCreate; }
    assert.equal(run.success, true, JSON.stringify(run));
    assert.equal((await raw(b)).batchStatus, "processed");
    await assertStatesMatchLedger(b, 3);
    assert.equal(await glOf(b), 3);

    // persistent: stops at the boundary after the re-reads (a recovery attempt, nothing posted past it)
    const c = await newBatch({ amounts: [1400, 1500] });
    n = 0;
    GL.create = async (...x) => { const out = await realCreate(...x); n += 1; if (n === 1) failures = 1000; return out; };
    try { run = await job.runBatchProcessing(String(c._id), TENANT, {}); } finally { GL.create = realCreate; failures = 0; }
    assert.equal(run.recoveryScheduled, true, JSON.stringify(run));
    assert.equal(await noOpenTransactions(), true);
    assert.equal(await glOf(c), 1);
  } finally {
    BatchMaintenanceGuard.collection.findOne = realFindOne;
    delete process.env.BATCH_GUARD_REREAD_DELAYS_MS;
    failures = 0;
  }
});

test("restart: a freshly started process respects the lock held in the database (its cron claims nothing), and processes the batch once the lock is released", async () => {
  const q = await newBatch();
  const lockId = nextLock();
  await maint.beginDrain({ lockId, by: "test" });
  await maint.lockAfterDrain({ lockId, by: "test", serviceDownConfirmed: true });
  const before = await raw(q);
  const out1 = await runTickChild();
  assert.equal(out1.code, 0, out1.err);
  assert.deepEqual(out1.json, { ticked: true, state: "locked" });
  assert.deepEqual(await raw(q), before, "unchanged by the restarted process");
  await releaseReconciled(lockId);
  const out2 = await runTickChild();
  assert.equal(out2.code, 0, out2.err);
  assert.equal((await raw(q)).batchStatus, "processed");
  await assertStatesMatchLedger(q, 3);
});
const fixtures = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
function childEnv(extra = {}) {
  const env = { ...process.env, CHILD_DB_URL: dbUrl, ...extra };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_LEDGER_DIR;
  return env;
}
function runTickChild() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(fixtures, "batchMaintenanceTick.child.mjs")], { env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code) => {
      const line = out.split("\n").reverse().find((l) => l.startsWith("{\"ticked\""));
      resolve({ code, err, json: line ? JSON.parse(line) : null });
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
test("transitions: concurrent begins (one wins), re-runs after a crash at each step resume, a release by another lock is refused, a crash between unstamp and open leaves it closed", async () => {
  // created before maintenance begins (afterwards the guard refuses creation, the test fixtures' too)
  const batches = await Promise.all([1, 2, 3, 4].map(() => newBatch({ status: "pending" })));
  const [a, b] = await Promise.all([maint.beginDrain({ lockId: "lock-a", by: "t" }), maint.beginDrain({ lockId: "lock-b", by: "t" })]);
  assert.equal([a.ok, b.ok].filter(Boolean).length, 1, JSON.stringify([a, b]));
  const winner = a.ok ? "lock-a" : "lock-b";
  // re-run of the same begin (its outcome was lost): ok, unchanged
  const again = await maint.beginDrain({ lockId: winner, by: "t" });
  assert.equal(again.ok, true);
  assert.equal((await guard()).history.length, 1);
  // crash mid-stamp: two batches stamped, state still draining
  await BatchDetail.collection.updateMany({ _id: { $in: batches.slice(0, 2).map((x) => x._id) } }, { $set: { maintenanceLockId: winner } });
  assert.equal((await create("ML-MIDSTAMP", "key-midstamp-0001")).status, 503, "still closed");
  let r = await maint.lockAfterDrain({ lockId: winner, by: "t", serviceDownConfirmed: true });
  assert.equal(r.ok, true);
  assert.equal(r.stamped, 2, "the rest stamped");
  // crash after the state change: re-run resumes (idempotent)
  r = await maint.lockAfterDrain({ lockId: winner, by: "t" });
  assert.equal(r.ok, true);
  assert.equal(r.resumed, true);
  assert.equal(await BatchDetail.collection.countDocuments({ maintenanceLockId: winner }), 4);
  // release by another lock: refused, nothing changed
  r = await maint.releaseLock({ lockId: "lock-other", by: "t" });
  assert.equal(r.ok, false);
  assert.equal(await BatchDetail.collection.countDocuments({ maintenanceLockId: winner }), 4);
  // crash between unstamp and open (the release had passed its reconciliation): closed, entries refused
  const rec = await reconcileBeforeRelease({ lockId: winner, by: "t", apply: true });
  await BatchDetail.collection.updateMany({ maintenanceLockId: winner }, { $set: { maintenanceLockId: null } });
  assert.equal((await maint.readMaintenanceState()).open, false);
  assert.equal((await create("ML-HALFRELEASE", "key-halfrel-00001")).status, 503);
  r = await maint.releaseLock({ lockId: winner, by: "t", findingsReviewedBy: "t", findingsDigest: rec.digest });
  assert.equal(r.ok, true);
  assert.equal((await guard()).state, "open");
  // concurrent releases: both ok, one transition recorded
  await maint.beginDrain({ lockId: "lock-c", by: "t" });
  const rs = await Promise.all([maint.releaseLock({ lockId: "lock-c", by: "t" }), maint.releaseLock({ lockId: "lock-c", by: "t" })]);
  assert.deepEqual(rs.map((x) => x.ok), [true, true]);
  assert.equal((await guard()).history.filter((h) => h.lockId === "lock-c" && h.to === "open").length, 1);
  assert.equal((await create("ML-REOPENED", "key-reopened-0001")).status, 201);
});

test("crash: a process killed inside a guarded entry commits nothing; the drain then begins and the guard stays consistent", async () => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import mongoose from "mongoose";
    await mongoose.connect(process.env.CHILD_DB_URL, { autoIndex: false, autoCreate: false });
    const { default: BatchDetail } = await import(${JSON.stringify(path.resolve(fixtures, "../../models/batch.detail.model.js"))});
    const { withBatchEntryGuard } = await import(${JSON.stringify(path.resolve(fixtures, "../../services/batch.maintenance.service.js"))});
    await withBatchEntryGuard(async (session) => {
      await BatchDetail.create([{ tenantId: "${TENANT}", type: "${BATCH_TYPE}", referenceNumber: "ML-KILLED", batchDate: new Date(), paymentDate: new Date(), createdBy: "x" }], { session });
      process.stdout.write("inside\\n");
      process.kill(process.pid, "SIGKILL");
    });
  `], { env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const exit = await new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  assert.equal(exit.signal, "SIGKILL");
  assert.match(out, /inside/);
  await abortOrphanTransactions(); // what the server does to a dead client's open transaction
  assert.equal(await BatchDetail.collection.countDocuments({ referenceNumber: "ML-KILLED" }), 0, "nothing committed");
  const d = await maint.beginDrain({ lockId: nextLock(), by: "t" });
  assert.equal(d.ok, true);
  assert.equal((await create("ML-AFTER-KILL", "key-afterkill-001")).status, 503);
});

// ---------------------------------------------------------------------------------------------------------------
const uncertain = () => Object.assign(new Error("commit result unknown"), { errorLabels: ["UnknownTransactionCommitResult"] });
// one injected fault, fired by the next guarded entry only (fixtures seeded afterwards are not affected)
const faultOnce = (when) => {
  let fired = false;
  maint.setEntryGuardFaultForTests(async ({ phase }) => {
    if (fired || phase !== when) return;
    fired = true;
    throw uncertain();
  });
};
test("uncertain commit outcomes are reconciled, never assumed: creation by its idempotency key, queueing by its request token, claims by their claim id", async () => {
  // create: not applied -> 503 uncertain, nothing created; the same request again creates it once
  faultOnce("before-commit");
  let r = await create("ML-UNC-1", "key-uncertain-001");
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "BATCH_OUTCOME_UNCERTAIN");
  assert.equal(await BatchDetail.collection.countDocuments({ idempotencyKey: "key-uncertain-001" }), 0);
  maint.setEntryGuardFaultForTests(null);
  r = await create("ML-UNC-1", "key-uncertain-001");
  assert.equal(r.status, 201);
  assert.equal(await BatchDetail.collection.countDocuments({ idempotencyKey: "key-uncertain-001" }), 1);
  // create: applied, result lost -> answered from the batch found by its key; exactly one batch
  faultOnce("after-commit");
  r = await create("ML-UNC-2", "key-uncertain-002");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.replayed ?? r.body.data?.replayed, true);
  assert.equal(await BatchDetail.collection.countDocuments({ idempotencyKey: "key-uncertain-002" }), 1);

  // queue: not applied -> 503 uncertain, still pending; applied -> 202, queued once by this request's token
  const p1 = await newBatch({ status: "pending" });
  faultOnce("before-commit");
  r = await queue(p1);
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "BATCH_OUTCOME_UNCERTAIN");
  assert.equal((await raw(p1)).batchStatus, "pending");
  faultOnce("after-commit");
  r = await queue(p1);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal((await raw(p1)).batchStatus, "queued");

  // consumer-path claim: not applied -> uncertain code, stays queued, nothing posted
  const q1 = await newBatch();
  faultOnce("before-commit");
  let run = await job.runBatchProcessing(String(q1._id), TENANT, {});
  assert.equal(run.code, "BATCH_OUTCOME_UNCERTAIN");
  assert.equal((await raw(q1)).batchStatus, "queued");
  assert.equal(await glOf(q1), 0);
  // applied -> found by its claim id and processed, every payment once
  faultOnce("after-commit");
  run = await job.runBatchProcessing(String(q1._id), TENANT, {});
  maint.setEntryGuardFaultForTests(null);
  assert.equal(run.success, true, JSON.stringify(run));
  await assertStatesMatchLedger(q1, 3);

  // cron claim: applied, result lost -> found by its claim id, processed once
  await BatchDetail.collection.updateMany({ batchStatus: "queued" }, { $set: { batchStatus: "processed" } });
  const q2 = await newBatch();
  faultOnce("after-commit");
  await cron.tick();
  maint.setEntryGuardFaultForTests(null);
  assert.equal((await raw(q2)).batchStatus, "processed");
  await assertStatesMatchLedger(q2, 3);
});

// ---------------------------------------------------------------------------------------------------------------
test("coordinator: one sequence however often it is triggered, in order, waits for running work, and on a drain timeout closes connections and exits 1", async () => {
  const order = [];
  let busy = true;
  const deps = {
    stopSchedulers: async () => order.push("stop-schedulers"),
    drainBatch: async () => order.push("drain-batch"),
    busy: () => ({ batchWork: busy, ddPrepare: false }),
    stopRelay: async () => order.push("stop-relay"),
    closeBroker: async () => order.push("close-broker"),
    closeDatabase: async () => order.push("close-database"),
  };
  const exits = [];
  coord.resetShutdownForTests();
  setTimeout(() => { order.push("work-finished"); busy = false; }, 200);
  const p1 = coord.shutdown("SIGTERM", { deps, drainTimeoutMs: 5000, exit: (c) => exits.push(c) });
  const p2 = coord.shutdown("SIGINT", { deps, drainTimeoutMs: 5000, exit: (c) => exits.push(c) });
  assert.equal(p1, p2, "one sequence");
  const res = await p1;
  assert.equal(res.drained, true);
  assert.deepEqual(order, ["stop-schedulers", "drain-batch", "work-finished", "stop-relay", "close-broker", "close-database"]);
  assert.deepEqual(exits, [0]);

  // timeout: work never finishes; every connection is closed and the exit code is 1
  coord.resetShutdownForTests();
  const closed = [];
  coord.registerHttpServer({ close: () => {}, closeIdleConnections: () => {}, closeAllConnections: () => closed.push("all") });
  order.length = 0;
  busy = true;
  const t0 = Date.now();
  const res2 = await coord.shutdown("SIGTERM", { deps, drainTimeoutMs: 300, exit: (c) => exits.push(c) });
  assert.equal(res2.timedOut, true);
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual(closed, ["all"]);
  assert.deepEqual(order, ["stop-schedulers", "drain-batch", "stop-relay", "close-broker", "close-database"]);
  assert.deepEqual(exits, [0, 1]);
  coord.resetShutdownForTests();
});

// ---- real SIGTERM to the real entry point (bin/account-service.js) ---------------------------------------------
// a service child left running by a failed test is killed (it would otherwise process the next test's batches)
const services = new Set();
after(() => { for (const c of services) c.kill("SIGKILL"); });
async function startService(extra = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "as-ml-svc-"));
  const env = childEnv({
    NODE_ENV: "production",
    PORT: "0",
    LOG_ROOT: cwd,
    BATCH_PROCESS_CRON_INTERVAL_MS: "200",
    ...extra,
  });
  // no broker URL: the service starts without messaging (no localhost fallback), as configured without a broker.
  // (With an unreachable broker URL, bin/account-service.js awaits the middleware's reconnect loop, about a minute,
  // before it listens: a pre-existing startup behaviour, recorded separately.)
  delete env.RABBIT_URL;
  delete env.RABBITMQ_URL;
  const child = spawn(process.execPath, [path.join(fixtures, "serviceEntry.child.mjs")], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  services.add(child);
  child.on("exit", () => services.delete(child));
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  return { child, exited, log: () => out, cwd };
}
const stepsOf = (log) => [...log.matchAll(/\[Shutdown\] step ([a-z-]+)/g)].map((m) => m[1]);
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const posted = (b) => BatchPaymentPosting.countDocuments({ tenantId: TENANT, batchDetailId: String(b._id), state: "posted" });

test("SIGTERM (real signal, real entry point) mid-batch: the batch stops at a payment boundary, the steps run in order, broker and database close, exit 0 inside the 10 s grace period; the retry later completes every payment once", async () => {
  const b = await newBatch({ amounts: [1000, 2000, 3000, 4000, 5000, 6000] });
  const svc = await startService({ SLOW_POST_MS: "400" });
  await waitFor(async () => (await posted(b)) >= 1, 30000, "the first posting");
  const t0 = Date.now();
  svc.child.kill("SIGTERM");
  const exit = await svc.exited;
  const elapsed = Date.now() - t0;
  const log = svc.log();
  assert.equal(exit.code, 0, log.slice(-4000));
  assert.ok(elapsed < 10000, `exited in ${elapsed} ms`);
  assert.deepEqual(stepsOf(log), ["stop-accepting", "stop-schedulers", "drain", "drained", "stop-relay", "close-broker", "close-database", "exit"]);
  const iBroker = log.indexOf("[Shutdown] step close-broker");
  const iDb = log.indexOf("[Shutdown] step close-database");
  assert.ok(log.indexOf("Event system shutdown complete", iBroker) > iBroker, "event system closed after close-broker");
  assert.ok(log.indexOf("RabbitMQ disconnected", iBroker) > iBroker, "amqplib connection closed after close-broker");
  assert.ok(log.indexOf("Mongo disconnected", iDb) > iDb, "database closed after close-database");
  assert.equal(await noOpenTransactions(), true, "no transaction left open");
  const k = await posted(b);
  assert.ok(k >= 1 && k < 6, `stopped part-way (${k} posted)`);
  await assertStatesMatchLedger(b, k);
  const w = await raw(b);
  assert.equal(w.batchStatus, "processing_in_progress");
  assert.equal(w.recoveryState, "pending");
  assert.match(w.recoveryHistory.at(-1).cause, /graceful shutdown/);
  await makeDue(b);
  await cron.tick();
  assert.equal((await raw(b)).batchStatus, "processed");
  await assertStatesMatchLedger(b, 6);
});

test("SIGTERM while idle: the same steps, exit 0 at once", async () => {
  const svc = await startService();
  await waitFor(async () => /API listening/.test(svc.log()), 30000, "the service to listen");
  const t0 = Date.now();
  svc.child.kill("SIGTERM");
  const exit = await svc.exited;
  assert.equal(exit.code, 0, svc.log().slice(-3000));
  assert.ok(Date.now() - t0 < 5000);
  assert.deepEqual(stepsOf(svc.log()), ["stop-accepting", "stop-schedulers", "drain", "drained", "stop-relay", "close-broker", "close-database", "exit"]);
});

test("SIGTERM with a payment that outlasts the drain timeout: exit 1 (logged), the open transaction commits nothing after the process is gone, and the interrupted batch is recovered and completed every payment once", async () => {
  const b = await newBatch({ amounts: [1000, 2000, 3000] });
  const svc = await startService({ SLOW_POST_MS: "3000", SHUTDOWN_DRAIN_TIMEOUT_MS: "500" });
  await waitFor(async () => (await posted(b)) >= 1, 30000, "the first posting");
  await sleep(300); // the second payment's transaction is open, waiting in its ledger write
  svc.child.kill("SIGTERM");
  const exit = await svc.exited;
  const log = svc.log();
  assert.equal(exit.code, 1, log.slice(-3000));
  assert.match(log, /SHUTDOWN_DRAIN_TIMEOUT/);
  await abortOrphanTransactions(); // the server aborts a dead client's transaction (lifetime limit)
  const k = await posted(b);
  await assertStatesMatchLedger(b, k);
  assert.equal(k, 1, "the interrupted payment committed nothing");
  // the lease classifies it (no progress), a guarded retry completes it
  process.env.BATCH_PROCESS_LEASE_MS = "30";
  try {
    await sleep(60);
    await cron.tick();
  } finally {
    delete process.env.BATCH_PROCESS_LEASE_MS;
  }
  assert.equal((await raw(b)).recoveryState, "pending");
  await makeDue(b);
  await cron.tick();
  assert.equal((await raw(b)).batchStatus, "processed");
  await assertStatesMatchLedger(b, 3);
});
