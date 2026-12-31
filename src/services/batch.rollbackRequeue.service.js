// Proposal A (owner direction 2026-12-31): before an earlier image runs, every queued batch is returned to pending
// in a controlled, audited step, and only after it is positively established that nothing of it was posted.
// docs/design/BATCH_MAINTENANCE_LOCK.md section 7.
//
// Why: the rollback image (1dcceb0) does not know the maintenance lock. Its cron claims every queued batch and its
// consumer path claims queued (and legacy "processing") batches, so a queued batch would be processed by it.
// A pending batch is claimed by neither (only queued work is claimed), so a stale batch.process message
// for it is a no-op in both images.
//
// Rules:
// - Only under the lock: the guard must be locked under the given lock id (nothing of the current code then
//   writes a batch), and only batches stamped with that lock id are touched (raw driver, stamp in the filter).
// - Positive evidence only: findPostedTraces (primary reads) must find nothing: no posting state, no ledger entry
//   under the batch's protocol-2 docNo prefix, no old-protocol ledger entry carrying its reference, posting never
//   started, no old-protocol posting references. A finding or an unreadable check leaves the batch queued and is
//   reported; the freeze then refuses (a queued batch remains), so the rollback cannot go ahead. Nothing is
//   frozen, reversed or corrected here: finance decides.
// - One compare-and-set per batch on the state it was read in (status, queue request, queued time, stamp). A batch
//   that changed meanwhile is counted, never touched.
// - Audited: each returned batch gets a maintenanceRequeues[] entry (when, who, why, the lock, its previous queue
//   request and time). Counts only in the result (no member, payment or amount data), for the receipt.
// - Dry run by default.
import BatchDetail from "../models/batch.detail.model.js";
import { readMaintenanceState } from "./batch.maintenance.service.js";
import { findPostedTraces } from "./batch.validation.service.js";

export async function requeueQueuedToPending({ lockId, by, reason, apply = false, now = new Date() } = {}) {
  const m = await readMaintenanceState();
  const result = {
    apply,
    at: now.toISOString(),
    maintenance: { state: m.state, lockId: m.lockId ?? null },
    queued: 0,
    eligible: 0,
    returned: 0,
    tracesFound: 0,
    unreadable: 0,
    changedMeanwhile: 0,
    notStamped: 0,
    refused: null,
  };
  if (!(lockId && m.state === "locked" && m.lockId === lockId)) {
    result.refused = `batch maintenance is not locked under ${lockId || "(no --lock-id)"} (state ${m.state}); nothing changed`;
    return result;
  }
  if (apply && !(typeof reason === "string" && reason.trim().length >= 3)) {
    result.refused = "--reason is required; nothing changed";
    return result;
  }
  const queued = await BatchDetail.collection
    .find({ isDeleted: false, batchStatus: "queued", processingFailedAt: null }, { readPreference: "primary" })
    .project({ _id: 1, tenantId: 1, referenceNumber: 1, batchStatus: 1, queuedAt: 1, queuedBy: 1, queueRequestId: 1, maintenanceLockId: 1, postingStartedAt: 1, postingRefs: 1 })
    .toArray();
  result.queued = queued.length;
  const eligible = [];
  for (const b of queued) {
    if (b.maintenanceLockId !== lockId) {
      result.notStamped += 1; // created or changed outside the lock: never touched
      continue;
    }
    let traces;
    try {
      traces = await findPostedTraces(String(b.tenantId), b);
    } catch {
      result.unreadable += 1;
      continue;
    }
    if (traces.length) {
      result.tracesFound += 1;
      continue;
    }
    eligible.push(b);
  }
  result.eligible = eligible.length;
  if (!apply) return result;
  for (const b of eligible) {
    const r = await BatchDetail.collection.updateOne(
      {
        _id: b._id,
        isDeleted: false,
        batchStatus: "queued",
        processingFailedAt: null,
        maintenanceLockId: lockId,
        queueRequestId: b.queueRequestId ?? null,
        queuedAt: b.queuedAt ?? null,
      },
      {
        $set: { batchStatus: "pending", queuedAt: null, queuedBy: null, queueRequestId: null, updatedAt: now },
        $push: {
          maintenanceRequeues: {
            at: now,
            by: by || null,
            reason: reason.trim(),
            lockId,
            fromStatus: "queued",
            toStatus: "pending",
            priorQueuedAt: b.queuedAt ?? null,
            priorQueuedBy: b.queuedBy ?? null,
            priorQueueRequestId: b.queueRequestId ?? null,
            evidence: "findPostedTraces: none",
          },
        },
      },
      { writeConcern: { w: "majority" } }
    );
    if (r.matchedCount === 1) result.returned += 1;
    else result.changedMeanwhile += 1;
  }
  return result;
}
