// Proposal B (owner direction 2026-12-31): a financial reconciliation is mandatory before the maintenance lock is
// released. docs/design/BATCH_MAINTENANCE_LOCK.md section 8. Read only, except that it records its result (counts
// and a digest, no member, payment or amount data) on the guard document; release refuses without a passing one.
//
// The window is the time since this lock was taken (draining -> locked): from then on nothing of the current code
// writes a batch, so any batch processing found in it was done by something that ignored the lock (an earlier
// image, a script). Findings (each blocks the release):
//   createdSince        batch documents created in the window
//   processingSince     batches updated in the window that are now queued / processing / in progress / processed
//   notStamped          batch documents not carrying this lock's stamp (created or rewritten outside the lock)
//   batchLedgerSince    ledger entries of any batch protocol (docNo "batch-...") created in the window
//   postingStatesSince  protocol-2 posting states created or updated in the window
//   requeuedTraced      batches returned to pending under this lock that now show posting traces
//   integrityProblems   protocol-2 batches with posting states that are not frozen for reconciliation and whose
//                       posting state disagrees with the ledger (checkBatchPostingIntegrity)
//   unreadable          checks that could not be made (fail closed)
// Reported, not blocking: frozenForReconciliation (batches already marked requiresReconciliation: finance's list).
// A fence (batch.legacyFence.service.js) must be removed first: the result describes the state the release opens.
// Release accepts a failing result only with --findings-reviewed-by naming who reviewed it and --findings-digest
// equal to the recorded digest (so the review covers exactly those findings); that is recorded in the history.
import crypto from "node:crypto";
import mongoose from "mongoose";
import BatchDetail from "../models/batch.detail.model.js";
import BatchPaymentPosting from "../models/batchPaymentPosting.model.js";
import BatchMaintenanceGuard, { MAINTENANCE_GUARD_ID } from "../models/batchMaintenanceGuard.model.js";
import { readMaintenanceState } from "./batch.maintenance.service.js";
import { findPostedTraces } from "./batch.validation.service.js";
import { checkBatchPostingIntegrity } from "./batch.posting.v2.service.js";
import GLTransaction from "../models/glTransaction.model.js";

const BLOCKING = ["createdSince", "processingSince", "notStamped", "batchLedgerSince", "postingStatesSince", "requeuedTraced", "integrityProblems", "unreadable"];

export async function lockedAt(lockId) {
  const g = await BatchMaintenanceGuard.collection.findOne({ _id: MAINTENANCE_GUARD_ID }, { projection: { history: 1 } });
  const entries = (g?.history || []).filter((h) => h.lockId === lockId && h.to === "locked" && h.from === "draining");
  return entries.length ? new Date(entries[entries.length - 1].at) : null;
}

export const findingsDigest = (findings) =>
  crypto.createHash("sha256").update(JSON.stringify(BLOCKING.map((k) => [k, findings[k] ?? 0]))).digest("hex").slice(0, 16);

export async function reconcileBeforeRelease({ lockId, by, apply = false, now = new Date() }) {
  const m = await readMaintenanceState();
  if (!(lockId && m.state === "locked" && m.lockId === lockId)) {
    return { ok: false, refused: `batch maintenance is not locked under ${lockId || "(no --lock-id)"} (state ${m.state})` };
  }
  // only the legacy fence blocks (a validator that existed before it, restored by unfence-legacy, does not)
  const [info] = await mongoose.connection.db.listCollections({ name: BatchDetail.collection.collectionName }).toArray();
  const fenceRecorded = await BatchMaintenanceGuard.collection.findOne({ _id: MAINTENANCE_GUARD_ID, legacyFence: { $exists: true } }, { projection: { _id: 1 } });
  if (fenceRecorded || JSON.stringify(info?.options?.validator ?? null).includes('"maintenanceLockId"')) {
    return { ok: false, refused: "the legacy fence is installed on batchdetails: remove it first (unfence-legacy)" };
  }
  const since = await lockedAt(lockId);
  if (!since) return { ok: false, refused: "no lock time recorded for this lock id" };
  const f = Object.fromEntries(BLOCKING.map((k) => [k, 0]));
  let frozenForReconciliation = 0;
  const read = async (fn) => {
    try {
      return await fn();
    } catch {
      f.unreadable += 1;
      return 0;
    }
  };
  const B = BatchDetail.collection;
  f.createdSince = await read(() => B.countDocuments({ createdAt: { $gt: since } }));
  f.processingSince = await read(() => B.countDocuments({ updatedAt: { $gt: since }, batchStatus: { $in: ["queued", "processing", "processing_in_progress", "processed"] } }));
  f.notStamped = await read(() => B.countDocuments({ maintenanceLockId: { $ne: lockId } }));
  f.batchLedgerSince = await read(() => GLTransaction.collection.countDocuments({ docNo: { $regex: "^batch-" }, createdAt: { $gt: since } }));
  f.postingStatesSince = await read(() => BatchPaymentPosting.collection.countDocuments({ $or: [{ createdAt: { $gt: since } }, { updatedAt: { $gt: since } }] }));
  frozenForReconciliation = await read(() => B.countDocuments({ requiresReconciliation: true }));
  // batches this lock returned to pending: still no posting traces
  const requeued = await read(() => B.find({ "maintenanceRequeues.lockId": lockId }).project({ _id: 1, tenantId: 1, referenceNumber: 1, postingStartedAt: 1, postingRefs: 1 }).toArray());
  for (const b of requeued || []) {
    try {
      if ((await findPostedTraces(String(b.tenantId), b)).length) f.requeuedTraced += 1;
    } catch {
      f.unreadable += 1;
    }
  }
  // protocol-2 batches with posting states, not already frozen for finance: posting state and ledger agree
  const withPostings = await read(() => BatchPaymentPosting.collection.distinct("batchDetailId"));
  for (const id of withPostings || []) {
    let b;
    try {
      b = await BatchDetail.findOne({ _id: id }).lean();
    } catch {
      f.unreadable += 1;
      continue;
    }
    if (!b || b.requiresReconciliation === true) continue;
    try {
      if ((await checkBatchPostingIntegrity(b)).length) f.integrityProblems += 1;
    } catch {
      f.unreadable += 1;
    }
  }
  const ok = BLOCKING.every((k) => f[k] === 0);
  const result = { ok, lockId, since: since.toISOString(), at: now.toISOString(), findings: f, frozenForReconciliation, digest: findingsDigest(f) };
  if (apply) {
    await BatchMaintenanceGuard.collection.updateOne(
      { _id: MAINTENANCE_GUARD_ID, state: "locked", lockId },
      {
        $set: { reconciliation: { lockId, at: now, by: by || null, ok, findings: f, frozenForReconciliation, digest: result.digest } },
        $push: { history: { at: now, from: "locked", to: "locked", lockId, by: by || null, reason: `release reconciliation ${ok ? "passed" : "FAILED"} (${result.digest})` } },
      },
      { writeConcern: { w: "majority" } }
    );
  }
  return result;
}

/**
 * For releaseLock: the recorded reconciliation of this lock, newer than every other change of the guard after it
 * was taken, passing, or failing with a review that names the exact digest.
 */
export async function releaseReconciliationGate({ lockId, findingsReviewedBy = null, findingsDigest: reviewedDigest = null }) {
  const g = await BatchMaintenanceGuard.collection.findOne({ _id: MAINTENANCE_GUARD_ID }, { projection: { reconciliation: 1, history: 1 } });
  const r = g?.reconciliation;
  if (!r || r.lockId !== lockId) return { ok: false, reason: "no release reconciliation recorded for this lock: run reconcile --apply first" };
  const later = (g.history || []).filter((h) => h.lockId === lockId && new Date(h.at) > new Date(r.at) && !String(h.reason || "").startsWith("release reconciliation"));
  if (later.length) return { ok: false, reason: "the guard changed after the reconciliation: run reconcile --apply again" };
  if (r.ok) return { ok: true, reconciliation: r };
  if (findingsReviewedBy && reviewedDigest && reviewedDigest === r.digest) return { ok: true, reconciliation: r, reviewed: { by: findingsReviewedBy, digest: r.digest } };
  return { ok: false, reason: `the release reconciliation found ${JSON.stringify(r.findings)} (digest ${r.digest}): release only after finance reviewed them (--findings-reviewed-by and --findings-digest)` };
}
