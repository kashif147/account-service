// Batch maintenance (owner 2026-12-30): the rollback procedure must ENFORCE quiescence, not only observe it.
//
// Three mechanisms, each closing what the one before cannot:
// 1. Guarded entries. Creation, queueing and every claim run in one transaction whose first write is a
//    conditional upsert of the guard document (state "open"). A transition (open -> draining) writes the same
//    document, so the database orders them: an entry commits before the transition, or its write fails (or
//    conflicts, and withTransaction re-runs it, then fails). A request already in flight when maintenance begins
//    cannot commit afterwards.
// 2. Cooperative drain. While the guard is not open, the cron classifies and claims nothing, the consumer path
//    claims nothing, the batch write routes answer 503 BATCH_MAINTENANCE, and a running batch stops at its next
//    payment boundary (the graceful-shutdown path). Each instance acknowledges on the guard whether anything of
//    it is still running (batch runs AND in-flight batch write requests): positive evidence that it stopped.
//    Locking also checks the database itself (progress inside the lease, imports in progress).
// 3. The stamp. Locking stamps every batch document (maintenanceLockId); the model's fence refuses every write
//    of this code to a stamped batch, including a worker or request that never saw the drain.
// The guard lives in the database, so all three hold across restarts. Reads are uncached (primary).
//
// The guard document is created by the first guarded entry or by beginDrain (upsert), never at startup; absent
// means open (no maintenance was ever begun). An unreadable guard is NOT open (fail closed).
import os from "node:os";
import mongoose from "mongoose";
import BatchMaintenanceGuard, { MAINTENANCE_GUARD_ID } from "../models/batchMaintenanceGuard.model.js";
import BatchDetail from "../models/batch.detail.model.js";
import logger from "../config/logger.js";
import { AppError } from "../errors/AppError.js";

export const MAINTENANCE_CODE = "BATCH_MAINTENANCE";
export const OUTCOME_UNCERTAIN_CODE = "BATCH_OUTCOME_UNCERTAIN";
export const INSTANCE_KEY = `${os.hostname().replace(/[^A-Za-z0-9_-]/g, "_")}-${process.pid}`;

export class BatchMaintenanceError extends Error {
  constructor(state) {
    super(`batch maintenance in progress (${state}): nothing is created, queued or claimed`);
    this.name = "BatchMaintenanceError";
    this.code = MAINTENANCE_CODE;
    this.state = state;
    this.statusCode = 503;
  }
}

const isDuplicateKey = (err) => err?.code === 11000 || /E11000/.test(err?.message || "");
/** A commit whose outcome the driver could not establish: it may or may not have applied. */
export const isUncertainCommit = (err) =>
  Boolean(err?.hasErrorLabel?.("UnknownTransactionCommitResult")) ||
  (Array.isArray(err?.errorLabels) && err.errorLabels.includes("UnknownTransactionCommitResult"));

/** Uncached read of the guard. Absent = open. A read failure is "unreadable": not open. */
export async function readMaintenanceState() {
  try {
    const g = await BatchMaintenanceGuard.collection.findOne({ _id: MAINTENANCE_GUARD_ID }, { readPreference: "primary" });
    if (!g) return { state: "open", open: true, lockId: null, absent: true };
    return { state: g.state, open: g.state === "open", lockId: g.lockId ?? null, version: g.version ?? 0, acks: g.acks || {} };
  } catch (err) {
    return { state: "unreadable", open: false, lockId: null, error: err.message };
  }
}

/** Payment-boundary read (proposal B, owner 2026-12-31): an UNREADABLE guard is read again up to `rereads` times
 * (BATCH_GUARD_REREAD_DELAYS_MS, default 250 and 750 ms: about 1 s in all) before the batch stops, so one transient
 * read failure does not stop a batch (and use one of its recovery attempts). A guard read as draining or locked stops
 * at once; still unreadable after the re-reads stops (fail closed). Nothing is posted while it waits. */
export async function readMaintenanceStateAtBoundary({ delaysMs = boundaryRereadDelays(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let m = await readMaintenanceState();
  const rereads = [];
  for (const d of delaysMs) {
    if (m.state !== "unreadable") break;
    await sleep(d);
    m = await readMaintenanceState();
    rereads.push(m.state);
  }
  return rereads.length ? { ...m, rereads } : m;
}

function boundaryRereadDelays() {
  const raw = process.env.BATCH_GUARD_REREAD_DELAYS_MS;
  const parsed = raw ? raw.split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n) && n >= 0 && n <= 1000) : [];
  return parsed.length ? parsed.slice(0, 2) : [250, 750];
}

// ---- in-flight batch work of this process (reported in the acknowledgement)
let inFlightWrites = 0;
let runsProbe = () => 0;
/** batch.process.job.service.js registers its run counter here (no import cycle). */
export function registerRunsProbe(fn) {
  runsProbe = fn;
}
export const inFlightBatchWrites = () => inFlightWrites;
export const batchWorkRunning = () => inFlightWrites + runsProbe() > 0;

/**
 * Runs fn(session) in a transaction that first takes the guard: { state: "open" } with entrySeq + 1 (upsert: an
 * absent guard is created open). Anything fn writes with the session commits only if maintenance had not begun at
 * commit time. Throws BatchMaintenanceError when it has; an uncertain commit outcome is re-thrown as is
 * (isUncertainCommit): the caller reconciles by what it wrote (claim id, idempotency key, queue token).
 */
// Test seam for uncertain commit outcomes (the driver retries an unknown commit result itself, for up to 120 s,
// so a real one cannot be produced quickly): fault({ phase }) may throw before the commit ("before-commit": the
// transaction aborts, nothing applied) or after it ("after-commit": applied, the result lost). Only under
// node --test (NODE_TEST_CONTEXT); refused anywhere else.
let entryFault = null;
export function setEntryGuardFaultForTests(fault) {
  if (!process.env.NODE_TEST_CONTEXT) throw new Error("setEntryGuardFaultForTests is for node --test only");
  entryFault = fault;
}

class GuardCreatedConcurrently extends Error {}

export async function withBatchEntryGuard(fn) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runGuardedEntry(fn);
    } catch (err) {
      if (err?.code === 20 || /Transaction numbers are only allowed/i.test(err?.message || "")) {
        // the database cannot run the guarded entry's transaction: nothing was written (fail closed)
        throw new AppError("Batch transactions are unavailable: nothing was changed", 503, "BATCH_TRANSACTIONS_UNAVAILABLE");
      }
      if (!(err instanceof GuardCreatedConcurrently) || attempt >= 3) throw err;
    }
  }
}

async function runGuardedEntry(fn) {
  const fault = process.env.NODE_TEST_CONTEXT ? entryFault : null;
  const session = await mongoose.startSession();
  session.batchEntryGuarded = true;
  try {
    let out;
    await session.withTransaction(
      async () => {
        try {
          await BatchMaintenanceGuard.collection.updateOne(
            { _id: MAINTENANCE_GUARD_ID, state: "open" },
            { $inc: { entrySeq: 1 }, $setOnInsert: { lockId: null, version: 0, acks: {}, history: [], createdAt: new Date() } },
            { session, upsert: true }
          );
        } catch (err) {
          // the guard exists and is not open: the upsert's insert collides with it. (Two first-ever entries racing
          // to create the guard can also collide: then it is open, and the entry is run again.)
          if (isDuplicateKey(err)) {
            const g = await BatchMaintenanceGuard.collection.findOne({ _id: MAINTENANCE_GUARD_ID });
            if (g?.state === "open") throw new GuardCreatedConcurrently();
            throw new BatchMaintenanceError(g?.state || "not open");
          }
          throw err;
        }
        out = await fn(session);
        if (fault) await fault({ phase: "before-commit" });
      },
      { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" }
    );
    if (fault) await fault({ phase: "after-commit" });
    return out;
  } finally {
    await session.endSession();
  }
}

// ---- transitions (the maintenance procedure; scripts/batch-maintenance.js). Each is a compare-and-set on the
// guard, idempotent for its own lockId, and re-read after the write, so an uncertain outcome is resolved by
// running the same step again.
function transitionEntry(from, to, lockId, by, reason) {
  return { at: new Date(), from, to, lockId, by: by || null, reason: reason || null };
}

export async function beginDrain({ lockId, by, reason }) {
  if (!lockId) throw new Error("lockId required");
  try {
    await BatchMaintenanceGuard.collection.updateOne(
      { _id: MAINTENANCE_GUARD_ID, state: "open" },
      {
        $set: { state: "draining", lockId, since: new Date(), by: by || null, reason: reason || null, acks: {} },
        $inc: { version: 1 },
        $push: { history: transitionEntry("open", "draining", lockId, by, reason) },
        $setOnInsert: { entrySeq: 0, createdAt: new Date() },
      },
      { upsert: true, writeConcern: { w: "majority" } }
    );
  } catch (err) {
    if (!isDuplicateKey(err)) throw err; // not open: decided below
  }
  const now = await readMaintenanceState();
  if (now.state === "draining" && now.lockId === lockId) return { ok: true, state: now.state, lockId };
  return { ok: false, state: now.state, lockId: now.lockId, reason: `guard is ${now.state}${now.lockId ? ` (lock ${now.lockId})` : ""}` };
}

/** What the database itself shows running: progress inside the lease (not waiting for a retry), imports started
 * within the import window. */
export async function databaseActivity({ now = new Date() } = {}) {
  const leaseMs = Number(process.env.BATCH_PROCESS_LEASE_MS) || 5 * 60 * 1000;
  const importMs = Number(process.env.BATCH_IMPORT_STALE_MS) || 10 * 60 * 1000;
  const c = BatchDetail.collection;
  const [workers, imports] = await Promise.all([
    c.countDocuments({ batchStatus: "processing_in_progress", recoveryState: { $ne: "pending" }, processingProgressAt: { $gt: new Date(now - leaseMs) } }),
    c.countDocuments({ fileImportStatus: "importing", fileImportStartedAt: { $gt: new Date(now - importMs) } }),
  ]);
  return { workers, imports };
}

/**
 * Locks after the drain: stamps every batch document, then moves draining -> locked. Requires positive evidence
 * that nothing is running: an acknowledgement (running: false, this lock) from every instance that acknowledged,
 * at least one, unless serviceDownConfirmed (the procedure verified the service is stopped; recorded); and, in
 * both cases, no activity in the database itself.
 */
export async function lockAfterDrain({ lockId, by, serviceDownConfirmed = false, now = new Date() }) {
  const m = await readMaintenanceState();
  if (m.state === "locked" && m.lockId === lockId) {
    const stamped = await stampAll(lockId); // idempotent: a crash between stamp and state is resumed
    return { ok: true, state: "locked", lockId, stamped, resumed: true };
  }
  if (m.state !== "draining" || m.lockId !== lockId) return { ok: false, reason: `guard is ${m.state}${m.lockId ? ` (lock ${m.lockId})` : ""}, not draining for ${lockId}` };
  const acks = Object.entries(m.acks || {}).filter(([, a]) => a?.lockId === lockId);
  const running = acks.filter(([, a]) => a.running !== false);
  if (!serviceDownConfirmed && (acks.length === 0 || running.length > 0)) {
    return { ok: false, reason: acks.length === 0 ? "no service instance has acknowledged the drain" : `${running.length} instance(s) still running batch work`, acks: acks.length };
  }
  const db = await databaseActivity({ now });
  if (db.workers > 0 || db.imports > 0) {
    return { ok: false, reason: `database shows activity: ${db.workers} batch(es) with progress inside the lease, ${db.imports} import(s) in progress`, ...db };
  }
  const stamped = await stampAll(lockId);
  const r = await BatchMaintenanceGuard.collection.updateOne(
    { _id: MAINTENANCE_GUARD_ID, state: "draining", lockId },
    {
      $set: { state: "locked", by: by || null },
      $inc: { version: 1 },
      $push: { history: transitionEntry("draining", "locked", lockId, by, serviceDownConfirmed ? "service down confirmed by the procedure" : `${acks.length} instance(s) acknowledged`) },
    },
    { writeConcern: { w: "majority" } }
  );
  const after = await readMaintenanceState();
  return { ok: r.matchedCount === 1 || (after.state === "locked" && after.lockId === lockId), state: after.state, lockId, stamped, acks: acks.length };
}

/** Stamps every batch document not yet stamped with this lock (raw driver: the fence does not apply). */
export async function stampAll(lockId) {
  const r = await BatchDetail.collection.updateMany({ maintenanceLockId: { $ne: lockId } }, { $set: { maintenanceLockId: lockId } }, { writeConcern: { w: "majority" } });
  return r.modifiedCount;
}

/** Release (a separate, approved step): unstamp first, then -> open. Idempotent; a crash between the two
 * leaves the guard closed (nothing proceeds) and the step is run again. */
export async function releaseLock({ lockId, by, reason, findingsReviewedBy = null, findingsDigest = null }) {
  const m = await readMaintenanceState();
  if (m.state === "open") return { ok: true, state: "open", unstamped: 0, alreadyOpen: true };
  if (m.lockId !== lockId) return { ok: false, reason: `guard is held by lock ${m.lockId}, not ${lockId}` };
  // proposal B: a locked guard is released only after a recorded, passing (or reviewed) financial reconciliation.
  // A drain that never reached "locked" stamped and froze nothing: it can be abandoned without one.
  let review = null;
  if (m.state === "locked") {
    const { releaseReconciliationGate } = await import("./batch.releaseReconciliation.service.js");
    const gate = await releaseReconciliationGate({ lockId, findingsReviewedBy, findingsDigest });
    if (!gate.ok) return { ok: false, reason: gate.reason };
    review = gate.reviewed || null;
  }
  // a legacy fence must be removed first: unstamping would violate it. A validator that is not a fence (one that
  // existed before, restored by unfence-legacy) does not block the release.
  const g0 = await BatchMaintenanceGuard.collection.findOne({ _id: MAINTENANCE_GUARD_ID }, { projection: { legacyFence: 1 } });
  const [info] = await mongoose.connection.db.listCollections({ name: BatchDetail.collection.collectionName }).toArray();
  const vjson = JSON.stringify(info?.options?.validator ?? null);
  if (g0?.legacyFence || vjson.includes('"maintenanceLockId"')) {
    return { ok: false, reason: "a legacy fence is installed on batchdetails: remove it first (unfence-legacy)" };
  }
  const u = await BatchDetail.collection.updateMany({ maintenanceLockId: lockId }, { $set: { maintenanceLockId: null } }, { writeConcern: { w: "majority" } });
  const r = await BatchMaintenanceGuard.collection.updateOne(
    { _id: MAINTENANCE_GUARD_ID, state: m.state, lockId },
    {
      $set: { state: "open", lockId: null, since: new Date(), by: by || null, reason: reason || null, acks: {} },
      $inc: { version: 1 },
      $push: { history: { ...transitionEntry(m.state, "open", lockId, by, reason), ...(review ? { findingsReviewedBy: review.by, findingsDigest: review.digest } : {}) } },
    },
    { writeConcern: { w: "majority" } }
  );
  const after = await readMaintenanceState();
  return { ok: r.matchedCount === 1 || after.state === "open", state: after.state, unstamped: u.modifiedCount };
}

/** Service side: acknowledge, for this instance, whether any batch work of it is still running. */
export async function acknowledgeMaintenance({ lockId, running = batchWorkRunning() }) {
  if (!lockId) return false;
  const r = await BatchMaintenanceGuard.collection.updateOne(
    { _id: MAINTENANCE_GUARD_ID, state: { $in: ["draining", "locked"] }, lockId },
    { $set: { [`acks.${INSTANCE_KEY}`]: { at: new Date(), lockId, running: Boolean(running), pid: process.pid } } }
  );
  if (r.matchedCount === 1) logger.warn({ alert: "BATCH_MAINTENANCE_ACK", lockId, running: Boolean(running) }, "[BatchMaintenance] acknowledged");
  return r.matchedCount === 1;
}

export function maintenanceRefusal(res) {
  return res.status(503).json({
    success: false,
    code: MAINTENANCE_CODE,
    message: "Batch processing is paused for maintenance. Nothing was changed; try again later.",
  });
}

/**
 * Wraps a batch write handler: a clear 503 while maintenance is not open (the guard and the fence are what
 * enforce it; this answers early), and counted as in-flight batch work until the handler has finished (not
 * when the response is sent: a client that disconnects does not end the count).
 */
export function batchWriteRoute(handler) {
  const wrapped = async function batchMaintenanceWrite(req, res, next) {
    // counted BEFORE the guard is read: a request whose read returns "open" just before the drain begins is
    // already visible to an acknowledgement taken in that gap (it reports running)
    inFlightWrites += 1;
    try {
      const m = await readMaintenanceState();
      if (!m.open) return maintenanceRefusal(res);
      await handler(req, res, next);
    } catch (err) {
      if (err instanceof BatchMaintenanceError && !res.headersSent) return maintenanceRefusal(res);
      return next(err);
    } finally {
      inFlightWrites -= 1;
    }
  };
  // the route still names its handler (route-order tests); the marker identifies the wrapper
  Object.defineProperty(wrapped, "name", { value: handler.name });
  wrapped.batchMaintenanceWrapped = true;
  return wrapped;
}

/** True when the batch exists and carries a maintenance stamp (a write to it matched nothing because of the
 * fence): the caller answers BATCH_MAINTENANCE instead of a misleading outcome. */
export async function isStamped(batchDetailId) {
  try {
    const d = await BatchDetail.collection.findOne({ _id: new mongoose.Types.ObjectId(String(batchDetailId)) }, { projection: { maintenanceLockId: 1 } });
    return Boolean(d?.maintenanceLockId);
  } catch {
    return false;
  }
}
