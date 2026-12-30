// Freeze before running an earlier image (docs/design/BATCH_POSTING_ROLLBACK_PLAN.md 3.2; owner 2026-12-30).
// Run only with the service stopped, after the drain (3.1), and only for an approved rollback. Each batch
// gets ONE compare-and-set on the state it was read in; nothing is reversed, deleted or corrected.
// - validation_failed (nothing posted by construction): gets the permanent processingFailedAt marker, so no
//   image can queue it again; it can no longer be reset (finance creates a new batch).
// - a protocol-2 batch processing_in_progress (waiting for a guarded retry, resuming, or interrupted and not
//   yet classified): failed + marker + requiresReconciliation; its posting state stays as the record.
// - a batch processing_in_progress under the old protocol means the drain is incomplete: counted, never
//   touched, and --apply refuses (fail closed).
// The result holds counts only (no member, payment or amount data), for the receipt.
import BatchDetail from "../models/batch.detail.model.js";
import BatchPaymentPosting from "../models/batchPaymentPosting.model.js";

export const ROLLBACK_FREEZE_PREFIX = "ROLLBACK_FREEZE";
const VALIDATION_REASON = `${ROLLBACK_FREEZE_PREFIX}: validation-failed batch frozen before running an earlier image; nothing of it was posted. Create a new batch instead.`;

const inProgress = { isDeleted: false, batchStatus: "processing_in_progress", processingFailedAt: null };

export async function rollbackFreeze({ apply = false, now = new Date() } = {}) {
  const result = {
    apply,
    at: now.toISOString(),
    validationFailed: { found: 0, frozen: 0, changedMeanwhile: 0 },
    protocol2InProgress: { found: 0, frozen: 0, changedMeanwhile: 0, waitingForRetry: 0, resuming: 0 },
    legacyInProgress: 0,
    queued: 0,
    refused: null,
  };
  const legacy = await BatchDetail.countDocuments({ ...inProgress, postingProtocol: { $ne: 2 } });
  result.legacyInProgress = legacy;
  result.queued = await BatchDetail.countDocuments({ isDeleted: false, batchStatus: "queued", processingFailedAt: null });
  const vf = await BatchDetail.find({ isDeleted: false, batchStatus: "validation_failed", processingFailedAt: null })
    .select("_id validationFailedAt")
    .lean();
  const p2 = await BatchDetail.find({ ...inProgress, postingProtocol: 2 })
    .select("_id tenantId processingClaimId processingProgressAt recoveryState")
    .lean();
  result.validationFailed.found = vf.length;
  result.protocol2InProgress.found = p2.length;
  result.protocol2InProgress.waitingForRetry = p2.filter((b) => b.recoveryState === "pending").length;
  result.protocol2InProgress.resuming = p2.filter((b) => b.recoveryState === "resuming").length;
  if (!apply) return result;
  if (legacy > 0) {
    result.refused = `${legacy} batch(es) in progress under the old protocol: the drain is incomplete; nothing changed`;
    return result;
  }

  for (const b of vf) {
    const r = await BatchDetail.updateOne(
      { _id: b._id, isDeleted: false, batchStatus: "validation_failed", processingFailedAt: null, validationFailedAt: b.validationFailedAt ?? null },
      { $set: { processingFailedAt: now, processingFailureReason: VALIDATION_REASON } }
    );
    if (r.matchedCount === 1) result.validationFailed.frozen += 1;
    else result.validationFailed.changedMeanwhile += 1;
  }
  for (const b of p2) {
    const posted = await BatchPaymentPosting.countDocuments({ tenantId: String(b.tenantId), batchDetailId: String(b._id), state: "posted" });
    const r = await BatchDetail.updateOne(
      {
        _id: b._id,
        ...inProgress,
        postingProtocol: 2,
        processingClaimId: b.processingClaimId ?? null,
        processingProgressAt: b.processingProgressAt ?? null,
      },
      {
        $set: {
          batchStatus: "failed",
          processingFailedAt: now,
          processingInterruptedAt: now,
          processingCompletedAt: now,
          requiresReconciliation: true,
          processingFailureReason: `${ROLLBACK_FREEZE_PREFIX}: protocol-2 batch frozen before running an earlier image; ${posted} payment(s) posted per its posting state. Not resumed; finance reconciles it.`,
          recoveryState: null,
          recoveryNotBefore: null,
        },
        $push: { recoveryHistory: { at: now, attempt: 0, cause: ROLLBACK_FREEZE_PREFIX, outcome: "frozen" } },
      }
    );
    if (r.matchedCount === 1) result.protocol2InProgress.frozen += 1;
    else result.protocol2InProgress.changedMeanwhile += 1;
  }
  return result;
}
