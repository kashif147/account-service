// Guarded automatic recovery of interrupted protocol-2 batches (increment c2, owner 2026-12-29).
//
// A protocol-2 batch whose processing was interrupted by a recoverable cause (no progress past the lease,
// transactions unavailable, an unresolved commit, a graceful shutdown) is not frozen at once: it gets at
// most MAX_RECOVERY_ATTEMPTS automatic retries.
// - The attempt count is persisted on the batch (`recoveryAttempts`), so restarts never reset it. An attempt is
//   counted when a retry is claimed and begins (owner 2026-12-31), not when it is scheduled.
// - A batch maintenance stop at a payment boundary is a maintenance deferral, not an interruption: it never
//   counts as an attempt (neither when it is recorded nor when its resume begins), is never frozen for
//   exhausted attempts, is counted apart (`maintenanceDeferrals`, history outcome "deferred:maintenance") and
//   is due at once (its resume is a guarded claim, so it begins only after the maintenance is released).
// - While maintenance is not open nothing is classified or scheduled by the lease (recoverInterruptedBatches),
//   and no retry is claimed (the claim is a guarded entry), so recovery is never scheduled over and over.
// - Retries are delayed (`recoveryNotBefore`; default 2, 10 and 30 minutes).
// - Before each retry the batch is reconciled with the ledger (`checkBatchPostingIntegrity`: every posting
//   state has its ledger entry and every protocol-2 ledger entry of the batch has its posting state, with
//   matching amounts). An uncertain transaction outcome is thereby settled by what the ledger and the
//   posting states hold, and the retry replays posted payments by their posting key instead of posting
//   them again.
// - Any inconsistency, an invalid claim or a non-recoverable failure (a ledger refusal) freezes the batch
//   at once: failed + processingFailedAt + reconciliation.
// - After the third unsuccessful attempt the batch is frozen and finance is notified (the completion event,
//   status failed, code BATCH_RECOVERY_EXHAUSTED; persistent alerts are increment e).
// Legacy (protocol 1) batches and failed batches are never resumed.
//
// While it waits, the batch STAYS `processing_in_progress`, with its claim replaced by a recovery claim
// (so a worker still alive is fenced out) and `recoveryState: "pending"`. That status is refused by every
// earlier image's queue endpoint and claimed by none of their workers; the earlier lease recovery freezes
// it, which is safe. A new status would instead be re-queued by the earlier queue endpoint
// (docs/design/BATCH_POSTING_ROLLBACK_PLAN.md section 4).
import { randomUUID } from "node:crypto";
import BatchDetail from "../models/batch.detail.model.js";
import BatchPaymentPosting from "../models/batchPaymentPosting.model.js";
import logger from "../config/logger.js";
import { checkBatchPostingIntegrity } from "./batch.posting.v2.service.js";

export const MAX_RECOVERY_ATTEMPTS = 3;
export const RECOVERY_PENDING = "pending";
export const RECOVERY_RESUMING = "resuming";
export const RECOVERY_KIND_INTERRUPTION = "interruption";
export const RECOVERY_KIND_MAINTENANCE = "maintenance";
const DEFAULT_DELAYS_MS = [2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000];

/** Delay before attempt n (0-based). BATCH_RECOVERY_DELAYS_MS="a,b,c" overrides (read at call time). */
export function recoveryDelayMs(attemptIndex) {
  const raw = String(process.env.BATCH_RECOVERY_DELAYS_MS || "").trim();
  const list = raw ? raw.split(",").map((v) => parseInt(v, 10)).filter((v) => Number.isFinite(v) && v >= 0) : [];
  const delays = list.length ? list : DEFAULT_DELAYS_MS;
  return delays[Math.min(attemptIndex, delays.length - 1)];
}

const FIELDS =
  "_id tenantId type batchStatus processingClaimId processingProgressAt postingProtocol postingStartedAt batchPayments recoveryAttempts recoveryState recoveryKind queuedBy createdBy description referenceNumber totalTransactions processingFailedAt";

/**
 * A protocol-2 batch was interrupted (cause: a short text, no member data). Freeze it, or schedule its next
 * guarded attempt, with one compare-and-set on the claim (and progress, when given) it was read with.
 * `publish(eventType, batch, payload)` sends the batch's completion event (passed in: no import cycle).
 * kind "maintenance": a batch maintenance stop (a deferral: no attempt, no exhaustion, due at once).
 * Returns { outcome: "scheduled" | "deferred" | "frozen" | "lost" | "unchanged", ... }.
 */
export async function scheduleRecoveryOrFreeze({ batchDetailId, claimId, progressAt, cause, kind = "interrupted", publish, now = new Date() }) {
  const filter = { _id: batchDetailId, isDeleted: false, batchStatus: "processing_in_progress", processingClaimId: claimId ?? null };
  if (progressAt !== undefined) filter.processingProgressAt = progressAt ?? null;
  const b = await BatchDetail.findOne(filter).select(FIELDS).read("primary").lean();
  if (!b) return { outcome: "lost" };
  const attempts = Number(b.recoveryAttempts || 0);

  const freeze = async (code, reason) => {
    const tenantId = String(b.tenantId);
    const posted = await BatchPaymentPosting.countDocuments({ tenantId, batchDetailId: String(b._id), state: "posted" }).catch(() => null);
    const rejected = await BatchPaymentPosting.countDocuments({ tenantId, batchDetailId: String(b._id), state: "rejected" }).catch(() => null);
    const message = `${code}: ${reason}`;
    const r = await BatchDetail.updateOne(filter, {
      $set: {
        batchStatus: "failed",
        processingFailedAt: now,
        processingInterruptedAt: now,
        processingCompletedAt: now,
        processingFailureReason: message,
        requiresReconciliation: true,
        recoveryState: null,
        recoveryNotBefore: null,
        ...(posted != null ? { processedTransactions: posted, failedTransactions: rejected ?? 0 } : {}),
      },
      $push: { recoveryHistory: { at: now, attempt: attempts, cause: String(cause).slice(0, 300), outcome: `frozen:${code}` } },
    });
    if (r.matchedCount !== 1) return { outcome: "lost" };
    logger.error({ alert: code, batchDetailId: String(b._id), tenantId, attempts, posted, cause: String(cause).slice(0, 300) }, "[BatchRecovery] ALERT: protocol-2 batch frozen; finance reconciliation required");
    if (publish) {
      await publish("batch.process.completed.v1", b, {
        status: "failed",
        code,
        interrupted: true,
        requiresReconciliation: true,
        recoveryAttempts: attempts,
        processedTransactions: posted ?? 0,
        totalTransactions: b.totalTransactions ?? 0,
        message,
      });
    }
    return { outcome: "frozen", code, attempts };
  };

  if (b.postingProtocol !== 2) return { outcome: "unchanged" }; // legacy batches: the caller freezes them as before
  if (kind === "refused") return freeze("BATCH_POSTING_REFUSED", cause);
  if (kind === "integrity") return freeze("BATCH_INTEGRITY_FAILURE", cause);
  const maintenance = kind === "maintenance";
  // attempts = retries that began; after the MAX_RECOVERY_ATTEMPTS-th began, a further interruption freezes
  if (!maintenance && attempts >= MAX_RECOVERY_ATTEMPTS) {
    return freeze("BATCH_RECOVERY_EXHAUSTED", `interrupted again after ${attempts} automatic recovery attempt(s) (${cause}); not resumed`);
  }

  // reconcile before retrying: whatever committed must be exactly what the posting states say
  let findings;
  try {
    findings = await checkBatchPostingIntegrity(b);
  } catch (err) {
    // the check could not be read: change nothing; the next tick classifies it again
    logger.error({ batchDetailId: String(b._id), error: err?.message }, "[BatchRecovery] reconciliation before retry could not be read; batch left as it is");
    return { outcome: "unchanged" };
  }
  if (findings.length) return freeze("BATCH_INTEGRITY_FAILURE", `reconciliation before retry failed: ${findings.slice(0, 5).join("; ")}`);

  const notBefore = maintenance ? now : new Date(now.getTime() + recoveryDelayMs(attempts));
  const recoveryClaim = `recovery-${randomUUID()}`;
  const r = await BatchDetail.updateOne(filter, {
    $set: {
      processingClaimId: recoveryClaim,
      processingProgressAt: now,
      recoveryState: RECOVERY_PENDING,
      recoveryKind: maintenance ? RECOVERY_KIND_MAINTENANCE : RECOVERY_KIND_INTERRUPTION,
      recoveryNotBefore: notBefore,
      recoveryLastReason: String(cause).slice(0, 300),
    },
    ...(maintenance ? { $inc: { maintenanceDeferrals: 1 } } : {}),
    // attempt: the attempt count so far (maintenance) or the number of the retry this schedules
    $push: { recoveryHistory: { at: now, attempt: maintenance ? attempts : attempts + 1, cause: String(cause).slice(0, 300), outcome: maintenance ? "deferred:maintenance" : "scheduled" } },
  });
  if (r.matchedCount !== 1) return { outcome: "lost" };
  if (maintenance) {
    logger.warn(
      { alert: "BATCH_MAINTENANCE_DEFERRED", batchDetailId: String(b._id), tenantId: String(b.tenantId), attempts, cause: String(cause).slice(0, 300) },
      "[BatchRecovery] protocol-2 batch stopped by batch maintenance; resumed after release (no recovery attempt spent)"
    );
    return { outcome: "deferred", attempts, recoveryClaim };
  }
  logger.warn(
    { alert: "BATCH_RECOVERY_SCHEDULED", batchDetailId: String(b._id), tenantId: String(b.tenantId), attempt: attempts + 1, of: MAX_RECOVERY_ATTEMPTS, notBefore, cause: String(cause).slice(0, 300) },
    "[BatchRecovery] protocol-2 batch interrupted; guarded retry scheduled"
  );
  return { outcome: "scheduled", attempt: attempts + 1, notBefore, recoveryClaim };
}

/**
 * Claim the next protocol-2 batch whose guarded retry is due, with a new claim id (the recovery claim it
 * holds is replaced in one compare-and-set). Returns { _id, tenantId } or null.
 */
export async function claimDueRecovery({ claimId, now = new Date(), session = null }) {
  const due = {
    isDeleted: false,
    batchStatus: "processing_in_progress",
    postingProtocol: 2,
    processingFailedAt: null,
    recoveryState: RECOVERY_PENDING,
    recoveryNotBefore: { $lte: now },
  };
  const set = { processingClaimId: claimId, processingProgressAt: now, recoveryState: RECOVERY_RESUMING };
  const opts = { sort: { recoveryNotBefore: 1 }, new: true, ...(session ? { session } : {}) };
  // a retry after an interruption: the attempt is counted here, in the claim itself, when it begins
  const retry = await BatchDetail.findOneAndUpdate({ ...due, recoveryKind: { $ne: RECOVERY_KIND_MAINTENANCE } }, { $set: set, $inc: { recoveryAttempts: 1 } }, opts)
    .select("_id tenantId recoveryAttempts recoveryKind")
    .lean();
  if (retry) return retry;
  // a resume after a maintenance deferral: no attempt
  return BatchDetail.findOneAndUpdate(
    { ...due, recoveryKind: RECOVERY_KIND_MAINTENANCE },
    { $set: set, $push: { recoveryHistory: { at: now, outcome: "resumed:maintenance" } } },
    opts
  )
    .select("_id tenantId recoveryAttempts recoveryKind")
    .lean();
}
