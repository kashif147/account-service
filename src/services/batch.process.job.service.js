import BatchDetail from "../models/batch.detail.model.js";
import { randomUUID } from "node:crypto";
import { BatchClaimLostError } from "../controllers/journal.controller.js";
import {
  BATCH_POSTING_PROTOCOL,
  BatchIntegrityError,
  BatchPostingRefusedError,
  checkBatchPostingIntegrity,
  checkPaymentIds,
  postBatchPaymentV2,
  postingCounts,
} from "./batch.posting.v2.service.js";
import logger from "../config/logger.js";
import { ensureLedgerIntegrity } from "./ledgerIntegrityGate.service.js";
import { BATCH_VALIDATION_FAILED, findPostedTraces, legacyBatchLedgerEntries } from "./batch.validation.service.js";
import { scheduleRecoveryOrFreeze } from "./batch.guardedRecovery.service.js";
import { BatchMaintenanceError, MAINTENANCE_CODE, OUTCOME_UNCERTAIN_CODE, isStamped, isUncertainCommit, readMaintenanceState, registerRunsProbe, withBatchEntryGuard } from "./batch.maintenance.service.js";
import { MAINTENANCE_FENCE } from "../models/batch.detail.model.js";

// Graceful shutdown (c2): the running batch stops at the next payment boundary (no transaction left open)
// and gets a guarded retry like any other interruption.
let shutdownRequested = false;
export function requestBatchShutdown() {
  shutdownRequested = true;
}
/** Tests only. */
export function resetBatchShutdown() {
  shutdownRequested = false;
}
class BatchShutdownError extends Error {
  constructor(message = "graceful shutdown: stopped at a payment boundary", { maintenance = false } = {}) {
    super(message);
    this.name = "BatchShutdownError";
    // stopped because batch maintenance began (not a failure): a maintenance deferral, never an attempt
    this.maintenance = maintenance;
  }
}
// runs of this process (cron and consumer path): a maintenance acknowledgement reports whether any is running
let activeRuns = 0;
export const activeBatchRuns = () => activeRuns;
registerRunsProbe(activeBatchRuns);
import { publisher } from "../rabbitMQ/index.js";

const PROCESS_BATCH_CHUNK_SIZE =
  parseInt(process.env.PROCESS_BATCH_CHUNK_SIZE, 10) || 250;

export async function publishBatchProgressEvent({
  eventType,
  tenantId,
  batchDetailId,
  queuedBy,
  createdBy,
  batchName,
  referenceNumber,
  description,
  payload,
}) {
  try {
    const resolvedTenantId = tenantId || null;
    const targetUserId = queuedBy || createdBy || null;
    await publisher.publish(
      eventType,
      {
        batchDetailId,
        tenantId: resolvedTenantId,
        userId: targetUserId,
        createdBy: createdBy || null,
        batchName: batchName || null,
        referenceNumber: referenceNumber || null,
        description: description || null,
        ...payload,
      },
      {
        tenantId: resolvedTenantId || undefined,
        exchange: "batch.events",
        routingKey: eventType,
        metadata: { service: "account-service", version: "1.0" },
      }
    );
  } catch (err) {
    logger.warn(
      { batchDetailId, eventType, err: err.message },
      "[BatchProcessJob] failed to publish event"
    );
  }
}

/**
 * Background job: process batch detail chunks via in-process journal posting.
 */
export async function runBatchProcessing(batchDetailId, tenantId = null, options = {}) {
  activeRuns += 1;
  try {
    const result = await runBatchProcessingCounted(batchDetailId, tenantId, options);
    // a run that lost its batch because maintenance stamped it reports maintenance, not a failure (no event)
    if (result?.interrupted && !result.recoveryScheduled && !result.code && (await isStamped(batchDetailId))) {
      return { ...result, success: false, code: MAINTENANCE_CODE, message: "batch maintenance: the batch is locked" };
    }
    return result;
  } finally {
    activeRuns -= 1;
  }
}

async function runBatchProcessingCounted(
  batchDetailId,
  tenantId = null,
  options = {}
) {
  const alreadyClaimed = options?.alreadyClaimed === true;
  // fail closed (design 2.14): nothing is claimed or posted until the ledger's unique indexes and
  // transactions are confirmed; the batch stays as it is (a queued batch is claimed later by the cron).
  if (!(await ensureLedgerIntegrity())) {
    logger.error({ batchDetailId, alert: "LEDGER_INTEGRITY_UNCONFIRMED" }, "[BatchProcess] ledger integrity not confirmed; batch not processed");
    return {
      success: false,
      processed: 0,
      failed: 0,
      code: "LEDGER_INTEGRITY_UNCONFIRMED",
      message: "Ledger integrity is not confirmed: the batch was not processed",
    };
  }
  // Interrupted-processing containment (P0, owner 2026-12-29): every claim has its own id, and every
  // later write of this run is conditional on it (`owned`), so once the batch has been classified as
  // interrupted (batch.recovery.service.js) this run can neither post on nor overwrite the outcome.
  const newClaimId = randomUUID();
  // shutting down: nothing new is claimed (the batch stays queued; the cron claims it after the restart)
  if (shutdownRequested && !alreadyClaimed) {
    return { success: false, processed: 0, failed: 0, code: "BATCH_SHUTDOWN_DEFERRED", message: "service shutting down: not claimed" };
  }
  // batch maintenance: the consumer path's claim is a guarded entry (it commits only while the guard is open)
  let batch;
  try {
    batch = alreadyClaimed
    ? await BatchDetail.findOne({
        _id: batchDetailId,
        isDeleted: false,
        batchStatus: "processing_in_progress",
        processingFailedAt: null,
        ...(options?.claimId ? { processingClaimId: options.claimId } : {}),
      }).lean()
    : await withBatchEntryGuard((session) => BatchDetail.findOneAndUpdate(
        {
          _id: batchDetailId,
          isDeleted: false,
          // only queued: a batch in the legacy "processing" status (no current code sets it) stays frozen
          batchStatus: "queued",
          // never a batch whose earlier processing failed after posting began (P0 containment)
          processingFailedAt: null,
        },
        {
          $set: {
            batchStatus: "processing_in_progress",
            processingStartedAt: new Date(),
            processingCompletedAt: null,
            processingClaimId: newClaimId,
            processingProgressAt: new Date(),
            postingStartedAt: null,
          },
        },
        { new: true, session }
      ).lean());
  } catch (err) {
    if (err instanceof BatchMaintenanceError) {
      logger.warn({ batchDetailId, state: err.state }, "[BatchProcess] batch maintenance in progress; not claimed (it stays queued)");
      return { success: false, processed: 0, failed: 0, code: MAINTENANCE_CODE, message: err.message };
    }
    if (!isUncertainCommit(err)) throw err;
    // the claim may or may not have committed: reconciled by its claim id, never assumed either way
    batch = await BatchDetail.findOne({ _id: batchDetailId, processingClaimId: newClaimId, ...MAINTENANCE_FENCE }).read("primary").lean();
    if (!batch) {
      logger.warn({ batchDetailId }, "[BatchProcess] claim outcome uncertain and not found: not claimed");
      return { success: false, processed: 0, failed: 0, code: OUTCOME_UNCERTAIN_CODE, message: "claim outcome uncertain; not claimed" };
    }
  }
  // an alreadyClaimed batch without a claim id (claimed by an older cron): take one now, conditionally
  if (batch && !batch.processingClaimId) {
    const took = await BatchDetail.findOneAndUpdate(
      { _id: batchDetailId, isDeleted: false, batchStatus: "processing_in_progress", processingFailedAt: null, processingClaimId: null },
      { $set: { processingClaimId: newClaimId, processingProgressAt: new Date(), postingStartedAt: null } },
      { new: true }
    ).lean();
    batch = took;
  }
  const claimId = batch?.processingClaimId ?? null;
  const owned = {
    _id: batchDetailId,
    isDeleted: false,
    batchStatus: "processing_in_progress",
    processingClaimId: claimId,
    // reads by `owned` see a stamped batch as not owned, as its fenced writes do (batch maintenance)
    ...MAINTENANCE_FENCE,
  };

  if (!batch) {
    const current = await BatchDetail.findOne({
      _id: batchDetailId,
      isDeleted: false,
    })
      .select("batchStatus")
      .lean();
    if (!current) {
      return { success: false, message: "Batch detail not found" };
    }
    if (current.batchStatus === "processed") {
      return {
        success: true,
        message: "Batch was already processed",
        processed: 0,
        failed: 0,
      };
    }
    return {
      success: false,
      message: `Batch is not ready for processing (status: ${current.batchStatus})`,
      processed: 0,
      failed: 0,
    };
  }
  if (batch.batchStatus === "processed") {
    return {
      success: true,
      message: "Batch was already processed",
      processed: 0,
      failed: 0,
    };
  }

  // Ledger postings use the batch record's own tenant (written under the uploader's trusted
  // tenant). A caller/event tenant that disagrees is refused rather than trusted.
  const ledgerTenantId =
    batch.tenantId != null && String(batch.tenantId).trim() !== ""
      ? String(batch.tenantId).trim()
      : null;
  if (!ledgerTenantId || (tenantId && String(tenantId).trim() !== ledgerTenantId)) {
    return {
      success: false,
      message: ledgerTenantId
        ? "Batch tenant does not match the requested tenant"
        : "Batch has no tenant; refusing to post ledger entries",
      processed: 0,
      failed: 0,
    };
  }

  const batchPayments = Array.isArray(batch.batchPayments)
    ? batch.batchPayments
    : [];
  const totalTransactions = batchPayments.length;
  const progressEvery = Math.max(1, PROCESS_BATCH_CHUNK_SIZE);
  const event = (eventType, payload) =>
    publishBatchProgressEvent({
      eventType,
      tenantId: tenantId || batch.tenantId || null,
      batchDetailId,
      queuedBy: batch.queuedBy,
      createdBy: batch.createdBy,
      batchName: batch.description || "",
      referenceNumber: batch.referenceNumber || "",
      description: batch.description || "",
      payload,
    });
  const counts = async () => {
    const c = await postingCounts(ledgerTenantId, batchDetailId);
    return { processed: c.posted, failed: c.rejected };
  };
  // the batch stops here (never counted as failed rows); kept frozen: failed + marker (+ reconciliation)
  const stop = async (kind, reason, { interrupted = false } = {}) => {
    const c = await counts().catch(() => ({ processed: null, failed: null }));
    const now = new Date();
    const alert = kind === "integrity" ? "BATCH_INTEGRITY_FAILURE" : kind === "refused" ? "BATCH_POSTING_REFUSED" : "BATCH_PROCESSING_INTERRUPTED";
    const r = await BatchDetail.updateOne(owned, {
      $set: {
        batchStatus: "failed",
        processingFailedAt: now,
        processingCompletedAt: now,
        ...(interrupted ? { processingInterruptedAt: now } : {}),
        processingFailureReason: `${alert}: ${reason}`,
        requiresReconciliation: true,
        recoveryState: null,
        recoveryNotBefore: null,
        totalTransactions,
        ...(c.processed != null ? { processedTransactions: c.processed, failedTransactions: c.failed } : {}),
      },
    });
    if (r.matchedCount !== 1) {
      logger.warn({ batchDetailId, claimId }, "[BatchProcessJob] claim lost before the stop was recorded");
      return { success: false, interrupted: true, message: reason, processed: c.processed ?? 0, failed: c.failed ?? 0 };
    }
    logger.error({ alert, batchDetailId, tenantId: ledgerTenantId, claimId, reason }, "[BatchProcessJob] batch stopped");
    await event("batch.process.completed.v1", {
      status: "failed",
      processedTransactions: c.processed ?? 0,
      failedTransactions: c.failed ?? 0,
      totalTransactions,
      message: `${alert}: ${reason}`,
    });
    return { success: false, code: alert, message: reason, processed: c.processed ?? 0, failed: c.failed ?? 0 };
  };

  // Refused before any financial posting starts (owner 2026-12-29): its own status, no permanent
  // failure marker, no reconciliation flag, never returned to pending automatically (finance may reset
  // it: batch.validation.service.js). Only once nothing posted is positively established; when that is
  // contradicted or cannot be read, the batch is stopped and frozen for reconciliation instead.
  const validationFail = async (code, reason) => {
    let traces;
    try {
      const fresh = await BatchDetail.findOne(owned).select("_id referenceNumber postingStartedAt postingRefs").read("primary").lean();
      if (!fresh) return { success: false, interrupted: true, message: "claim lost", processed: 0, failed: 0 };
      traces = await findPostedTraces(ledgerTenantId, fresh);
    } catch (err) {
      return stop("integrity", `${code}: ${reason}; whether anything was posted could not be established (${err?.message || err})`);
    }
    if (traces.length) return stop("integrity", `${code}: ${reason}; but ${traces.join(", ")}`);
    const now = new Date();
    const message = `${code}: ${reason}`;
    const r = await BatchDetail.updateOne(
      { ...owned, postingStartedAt: null },
      {
        $set: {
          batchStatus: BATCH_VALIDATION_FAILED,
          validationFailedAt: now,
          validationFailureCode: code,
          processingFailureReason: message,
          processingCompletedAt: now,
          requiresReconciliation: false,
          totalTransactions,
          processedTransactions: 0,
          failedTransactions: 0,
        },
      }
    );
    if (r.matchedCount !== 1) {
      logger.warn({ batchDetailId, claimId }, "[BatchProcessJob] claim lost before the validation failure was recorded");
      return { success: false, interrupted: true, message, processed: 0, failed: 0 };
    }
    logger.warn({ alert: code, batchDetailId, tenantId: ledgerTenantId, claimId, reason }, "[BatchProcessJob] batch failed validation before posting; nothing posted");
    // consumers read status "failed" (notification-service says "completed" for anything else)
    await event("batch.process.completed.v1", {
      status: "failed",
      batchStatus: BATCH_VALIDATION_FAILED,
      code,
      processedTransactions: 0,
      failedTransactions: 0,
      totalTransactions,
      message: `Batch validation failed before posting; nothing was posted. ${reason}`,
    });
    return { success: false, code, validationFailed: true, message: reason, processed: 0, failed: 0 };
  };

  if (batchPayments.length === 0) return validationFail("BATCH_EMPTY", "the batch has no payments to process");

  // Protocol 2 (permanent posting protection): a batch whose processing never began under the old
  // protocol is processed under protocol 2; an old-protocol batch that already began posting stays frozen.
  if (batch.postingProtocol !== BATCH_POSTING_PROTOCOL) {
    // old-protocol ledger entries for this batch (random batch- docNo; the batch is named only in the memo
    // by its reference): posting began before, whatever the batch fields say. Fail safe: a reference
    // shared with another batch also stops it (finance reviews it).
    const legacy = await legacyBatchLedgerEntries(ledgerTenantId, batch);
    if (legacy > 0) return stop("integrity", `${legacy} ledger entr(y/ies) of the previous protocol carry this batch's reference; not continued (legacy batches stay frozen)`);
    const up = await BatchDetail.updateOne(
      { ...owned, postingStartedAt: null, "postingRefs.0": { $exists: false } },
      { $set: { postingProtocol: BATCH_POSTING_PROTOCOL } }
    );
    if (up.matchedCount !== 1) {
      const still = await BatchDetail.exists(owned);
      if (!still) return { success: false, interrupted: true, message: "claim lost", processed: 0, failed: 0 };
      return stop("integrity", "posting began under the previous protocol; not continued (legacy batches stay frozen)");
    }
    owned.postingProtocol = BATCH_POSTING_PROTOCOL;
  } else {
    owned.postingProtocol = BATCH_POSTING_PROTOCOL;
  }

  // every payment carries its own distinct id: it is the posting key
  const idProblem = checkPaymentIds(batchPayments);
  if (idProblem) return validationFail("BATCH_PAYMENT_IDS_INVALID", idProblem);

  // whatever is already posted for this batch must be consistent before anything more is posted
  const before = await checkBatchPostingIntegrity(batch);
  if (before.length) return stop("integrity", before.slice(0, 5).join("; "));

  if (alreadyClaimed) {
    await BatchDetail.updateOne(owned, { $set: { processingStartedAt: new Date(), processingCompletedAt: null } });
  }
  const started = await BatchDetail.updateOne(
    { ...owned, postingStartedAt: null },
    { $set: { postingStartedAt: new Date(), processingProgressAt: new Date() } }
  );
  if (started.matchedCount !== 1 && !(await BatchDetail.exists(owned))) {
    return { success: false, interrupted: true, message: "claim lost before posting", processed: 0, failed: 0 };
  }

  const paymentDate = batch.paymentDate instanceof Date ? batch.paymentDate : new Date(batch.paymentDate);
  const results = [];
  const errors = [];
  try {
    for (let i = 0; i < batchPayments.length; i += 1) {
      if (shutdownRequested) throw new BatchShutdownError();
      // batch maintenance (uncached): stop at this boundary, no transaction open. Maintenance begun: a
      // maintenance deferral; a read failure also stops, as an interruption (the state is not known)
      const maint = await readMaintenanceState();
      if (!maint.open) {
        if (maint.state === "unreadable") throw new BatchShutdownError("batch maintenance state unreadable: stopped at a payment boundary");
        throw new BatchShutdownError(`batch maintenance (${maint.state}): stopped at a payment boundary`, { maintenance: true });
      }
      const payment = batchPayments[i];
      const out = await postBatchPaymentV2({ batch, claimId, payment, index: i, paymentDate });
      if (out.state === "posted") results.push({ index: i, paymentId: String(payment._id), docNo: out.docNo, replayed: out.replayed });
      else errors.push({ index: i, paymentId: String(payment._id), membershipNumber: payment?.membershipNumber, reason: out.reason });
      if ((i + 1) % progressEvery === 0 && i + 1 < batchPayments.length) {
        const c = await counts();
        const w = await BatchDetail.updateOne(owned, {
          $set: { totalTransactions, processedTransactions: c.processed, failedTransactions: c.failed },
        });
        if (w.matchedCount !== 1) throw new BatchClaimLostError(batchDetailId);
        await event("batch.process.progress.v1", {
          status: "processing_in_progress",
          processedTransactions: c.processed,
          failedTransactions: c.failed,
          totalTransactions,
        });
      }
    }

    // completion only when every payment has its durable state and the batch reconciles with the ledger
    const c = await counts();
    if (c.processed + c.failed !== totalTransactions) {
      throw new BatchIntegrityError(`${c.processed} posted + ${c.failed} rejected does not equal ${totalTransactions} payments`);
    }
    const afterCheck = await checkBatchPostingIntegrity(batch);
    if (afterCheck.length) throw new BatchIntegrityError(afterCheck.slice(0, 5).join("; "));
    const completed = await BatchDetail.updateOne(owned, {
    $set: {
      batchStatus: "processed",
      processingCompletedAt: new Date(),
      recoveryState: null,
      recoveryNotBefore: null,
      totalTransactions,
      processedTransactions: c.processed,
      failedTransactions: c.failed,
    },
  });
    if (completed.matchedCount !== 1) {
      logger.warn({ batchDetailId, claimId }, "[BatchProcessJob] claim lost before completion was recorded");
      return { success: false, interrupted: true, message: "Batch was classified as interrupted before its completion was recorded", ...c };
    }
    await event("batch.process.completed.v1", {
      status: "processed",
      processedTransactions: c.processed,
      failedTransactions: c.failed,
      totalTransactions,
    });
    return {
      success: true,
      processed: c.processed,
      failed: c.failed,
      results,
      errors: errors.length ? errors : undefined,
    };
  } catch (err) {
    if (err instanceof BatchClaimLostError) {
      logger.warn({ batchDetailId, claimId }, "[BatchProcessJob] claim lost; posting stopped");
      const c = await counts().catch(() => ({ processed: 0, failed: 0 }));
      return { success: false, interrupted: true, message: err.message, ...c };
    }
    if (err instanceof BatchIntegrityError) return stop("integrity", err.message);
    if (err instanceof BatchPostingRefusedError) return stop("refused", err.message);
    // recoverable (transactions unavailable, an unresolved commit, a shutdown, any other error):
    // a guarded retry (at most 3, reconciled first), or frozen when exhausted or inconsistent
    if (owned.postingProtocol === BATCH_POSTING_PROTOCOL) {
      const cause = err?.message || String(err);
      const out = await scheduleRecoveryOrFreeze({
        batchDetailId,
        claimId,
        cause,
        kind: err?.maintenance ? "maintenance" : "interrupted",
        publish: (eventType, b, payload) => event(eventType, payload),
      }).catch((e) => ({ outcome: "error", error: e }));
      const c = await counts().catch(() => ({ processed: 0, failed: 0 }));
      if (out.outcome === "deferred") {
        // not failed: resumed after the maintenance is released (no completion event, no attempt spent)
        return { success: false, interrupted: true, maintenanceDeferred: true, code: MAINTENANCE_CODE, message: cause, ...c };
      }
      if (out.outcome === "scheduled") {
        return { success: false, interrupted: true, recoveryScheduled: true, recoveryAttempt: out.attempt, message: cause, ...c };
      }
      if (out.outcome === "frozen") return { success: false, code: out.code, message: cause, ...c };
      if (out.outcome === "lost") return { success: false, interrupted: true, message: "claim lost", ...c };
      // the recovery could not be recorded: freeze (fail safe)
    }
    return stop("interrupted", err?.message || String(err), { interrupted: true });
  }
}
