// Interrupted batch processing (P0 containment, owner 2026-12-29; protocol-2 batches: guarded recovery, c2).
// Protocol 2 (increment c1): batches are posted with a durable posting state per payment in the same
// transaction as its ledger entry (batch.posting.v2.service.js), and no write-ahead postingRefs; the reason
// then counts the committed postings. The write-ahead description below applies to old-protocol batches.
// Protocol-2 batches are no longer frozen here: they get at most 3 guarded automatic recovery attempts
// (increment c2, batch.guardedRecovery.service.js); a batch waiting for its retry is skipped. Old-protocol
// batches stay frozen as below.
//
// A batch is claimed for processing with its own claim id; the worker bumps processingProgressAt after
// every posted payment (batch.process.job.service.js). A batch still processing_in_progress whose
// progress is older than the lease has a worker that stopped: the service restarted or the worker hung.
// Such a batch is classified as interrupted, by one conditional update on the claim and progress it was
// read with (so a worker that just made progress, or a second classifier, cannot race it):
//   failed + processingFailedAt (never processed again, never deleted: see batch.detail.controller.js)
//   + requiresReconciliation + the reason + its posting references.
// It is never resumed: resuming would post its payments again. Every payment's docNo is written on the
// batch BEFORE it is posted (write-ahead, conditional on the claim), so the reason says how many recorded
// payments reached the ledger. A worker that is still alive finds its claim gone at its next write and
// stops before its next payment (at most the one it was already posting lands, and it is recorded). A worker that makes progress is never classified, however long the
// batch takes. Batches queued behind it then proceed (the cron waits only for a batch in progress).
import BatchDetail from "../models/batch.detail.model.js";
import GLTransaction from "../models/glTransaction.model.js";
import logger from "../config/logger.js";
import { publishBatchProgressEvent } from "./batch.process.job.service.js";
import { scheduleRecoveryOrFreeze, RECOVERY_PENDING } from "./batch.guardedRecovery.service.js";
import { readMaintenanceState } from "./batch.maintenance.service.js";

/** Send a batch's event (shared by the freeze and the guarded recovery). */
export function publishForBatch(eventType, b, payload) {
  return publishBatchProgressEvent({
    eventType,
    tenantId: b.tenantId || null,
    batchDetailId: String(b._id),
    queuedBy: b.queuedBy,
    createdBy: b.createdBy,
    batchName: b.description || "",
    referenceNumber: b.referenceNumber || "",
    description: b.description || "",
    payload,
  });
}

export const BATCH_INTERRUPTED_ALERT = "BATCH_PROCESSING_INTERRUPTED";
const DEFAULT_LEASE_MS = 5 * 60 * 1000;

/** Read at call time, so tests and operators can change it without a restart of the module. */
export function batchProcessLeaseMs() {
  const v = parseInt(process.env.BATCH_PROCESS_LEASE_MS || "", 10);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_LEASE_MS;
}

const lastProgress = (b) => b.processingProgressAt || b.processingStartedAt || b.updatedAt || b.createdAt || null;

/**
 * Classify every batch whose processing stopped making progress as interrupted.
 * Returns the batches classified by this call.
 */
export async function recoverInterruptedBatches({ now = new Date(), leaseMs = batchProcessLeaseMs() } = {}) {
  // batch maintenance not open (draining, locked, or the guard unreadable): nothing is classified or scheduled
  // (owner 2026-12-31: no repeated recovery scheduling while the maintenance lock is active). The cron tick
  // checks this too; here it also holds for any other caller.
  if (!(await readMaintenanceState()).open) return [];
  // a protocol-2 batch waiting for its guarded retry is not interrupted again by waiting. Only with the
  // protocol marker: a batch carrying a recovery state without it is never retried, so it is classified
  // here like any legacy batch (frozen) rather than left waiting forever (owner 2026-12-30: the marker is
  // enforced throughout recovery)
  const candidates = await BatchDetail.find({
    isDeleted: false,
    batchStatus: "processing_in_progress",
    $nor: [{ recoveryState: RECOVERY_PENDING, postingProtocol: 2 }],
  })
    .select("_id tenantId processingClaimId processingProgressAt processingStartedAt postingStartedAt updatedAt createdAt processedTransactions failedTransactions totalTransactions postingRefs postingProtocol queuedBy createdBy description referenceNumber")
    .lean();
  const classified = [];
  for (const b of candidates) {
    const last = lastProgress(b);
    if (last && now.getTime() - new Date(last).getTime() <= leaseMs) continue; // still making progress
    if (b.postingProtocol === 2) {
      const out = await scheduleRecoveryOrFreeze({
        batchDetailId: b._id,
        claimId: b.processingClaimId ?? null,
        progressAt: b.processingProgressAt ?? null,
        cause: `no processing progress for more than ${Math.round(leaseMs / 1000)} s (the service restarted or the worker stopped)`,
        publish: publishForBatch,
        now,
      });
      if (out.outcome === "scheduled" || out.outcome === "frozen") {
        classified.push({ alert: out.outcome === "frozen" ? out.code : "BATCH_RECOVERY_SCHEDULED", batchDetailId: String(b._id), tenantId: b.tenantId ?? null, outcome: out.outcome, attempt: out.attempt ?? out.attempts });
      }
      continue;
    }
    const refs = Array.isArray(b.postingRefs) ? b.postingRefs : [];
    const recordedCount = refs.length;
    // which of the recorded (written-ahead) payments reached the ledger
    let postedCount = 0;
    if (recordedCount && b.tenantId) {
      postedCount = await GLTransaction.countDocuments({ tenantId: String(b.tenantId), docNo: { $in: refs.map((r) => r.docNo).filter(Boolean) } });
    }
    const stage = !b.postingStartedAt ? "before posting" : "after posting began";
    let reason = `Interrupted ${stage}: no processing progress for more than ${Math.round(leaseMs / 1000)} s (the service restarted or the worker stopped). ${recordedCount} payment(s) recorded before posting, ${postedCount} of them found in the ledger. Not resumed; the batch's ledger entries need reconciliation.`;
    const r = await BatchDetail.updateOne(
      {
        _id: b._id,
        isDeleted: false,
        batchStatus: "processing_in_progress",
        processingClaimId: b.processingClaimId ?? null,
        processingProgressAt: b.processingProgressAt ?? null,
      },
      {
        $set: {
          batchStatus: "failed",
          processingFailedAt: now,
          processingInterruptedAt: now,
          processingCompletedAt: now,
          processingFailureReason: reason,
          requiresReconciliation: true,
        },
      }
    );
    if (r.matchedCount !== 1) continue; // progress was made, or another classifier won
    const info = {
      alert: BATCH_INTERRUPTED_ALERT,
      batchDetailId: String(b._id),
      tenantId: b.tenantId ?? null,
      claimId: b.processingClaimId ?? null,
      stage,
      postingStarted: Boolean(b.postingStartedAt),
      recordedCount,
      postedCount,
      processedTransactions: b.processedTransactions ?? 0,
      totalTransactions: b.totalTransactions ?? 0,
      lastProgressAt: last,
    };
    logger.error(info, "[BatchRecovery] ALERT: batch processing interrupted; marked failed, requires reconciliation");
    await publishBatchProgressEvent({
      eventType: "batch.process.completed.v1",
      tenantId: b.tenantId || null,
      batchDetailId: String(b._id),
      queuedBy: b.queuedBy,
      createdBy: b.createdBy,
      batchName: b.description || "",
      referenceNumber: b.referenceNumber || "",
      description: b.description || "",
      payload: {
        status: "failed",
        interrupted: true,
        requiresReconciliation: true,
        processedTransactions: postedCount,
        totalTransactions: b.totalTransactions ?? 0,
        message: reason,
      },
    });
    classified.push(info);
  }
  return classified;
}
