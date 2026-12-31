import BatchDetail, { MAINTENANCE_FENCE } from "../models/batch.detail.model.js";
import { randomUUID } from "node:crypto";
import { runBatchProcessing, requestBatchShutdown } from "./batch.process.job.service.js";
import { acknowledgeMaintenance, BatchMaintenanceError, isUncertainCommit, readMaintenanceState, withBatchEntryGuard } from "./batch.maintenance.service.js";
import { claimDueRecovery, RECOVERY_PENDING } from "./batch.guardedRecovery.service.js";
import { recoverInterruptedBatches } from "./batch.recovery.service.js";
import logger from "../config/logger.js";
import { ensureLedgerIntegrity } from "./ledgerIntegrityGate.service.js";

const DEFAULT_INTERVAL_MS = 30 * 1000;

let timer = null;
// a tick is classifying, checking or claiming (ticks never overlap in that section)
let ticking = false;
// the claim of the run this cron started and is still awaiting (null when none)
let runningClaim = null;
// that run's promise (graceful shutdown waits for it)
let runningRun = null;

// Exported for tests (the cron path claims and loads with alreadyClaimed).
export async function tick() {
  if (ticking) return;
  ticking = true;
  let myClaim = null;
  let next = null;
  try {
    // batch maintenance (uncached): nothing is classified or claimed; acknowledge whether a run of this
    // process is still going (it stops at its next payment boundary). Unknown state: also nothing.
    const maintenance = await readMaintenanceState();
    if (!maintenance.open) {
      if (maintenance.lockId) await acknowledgeMaintenance({ lockId: maintenance.lockId }).catch(() => false);
      return;
    }
    // Interrupted-processing containment (P0, 2026-12-29): first classify batches whose processing
    // stopped making progress (restart, or a hung worker), so they never block the queue.
    try {
      await recoverInterruptedBatches();
    } catch (error) {
      logger.error({ err: error.message }, "[BatchCron] interrupted-batch recovery failed");
    }
    // a run of this process still holds its claim: wait for it. A run whose batch was classified as
    // interrupted has lost its claim (it stops at its next write) and no longer blocks the queue.
    if (runningClaim) {
      const stillOwned = await BatchDetail.exists({ processingClaimId: runningClaim, batchStatus: "processing_in_progress" });
      if (stillOwned) return;
      runningClaim = null;
    }
    // a protocol-2 batch waiting for its guarded retry does not hold the queue
    const inProgressBatch = await BatchDetail.findOne({
      isDeleted: false,
      batchStatus: "processing_in_progress",
      recoveryState: { $ne: RECOVERY_PENDING },
    })
      .select("_id")
      .lean();
    if (inProgressBatch) return;

    // fail closed (design 2.14): no batch is claimed until the ledger's unique indexes and transactions
    // are confirmed, so a batch is never processed into a run of 503 posting failures.
    if (!(await ensureLedgerIntegrity())) {
      logger.error({ alert: "LEDGER_INTEGRITY_UNCONFIRMED" }, "[BatchCron] ledger integrity not confirmed; no batch claimed");
      return;
    }
    myClaim = randomUUID();
    // a due guarded retry first (increment c2): its recovery claim is replaced by this run's claim
    // both claims are guarded entries: they commit only while the maintenance guard is open. An idle tick
    // (nothing due, nothing queued) does not enter the guard, so it writes nothing.
    const candidate =
      (await BatchDetail.exists({ isDeleted: false, batchStatus: "processing_in_progress", postingProtocol: 2, processingFailedAt: null, recoveryState: RECOVERY_PENDING, recoveryNotBefore: { $lte: new Date() } })) ||
      (await BatchDetail.exists({ isDeleted: false, batchStatus: "queued", processingFailedAt: null }));
    if (!candidate) return;
    try {
      next = await withBatchEntryGuard(async (session) => {
        const due = await claimDueRecovery({ claimId: myClaim, session });
        if (due) return { ...due, resumed: true };
        return BatchDetail.findOneAndUpdate(
          {
            isDeleted: false,
            batchStatus: "queued",
            // never a batch whose earlier processing failed after posting began (P0 containment)
            processingFailedAt: null,
          },
          {
            $set: {
              batchStatus: "processing_in_progress",
              processingStartedAt: new Date(),
              processingCompletedAt: null,
              processingClaimId: myClaim,
              processingProgressAt: new Date(),
              postingStartedAt: null,
            },
          },
          { sort: { createdAt: 1 }, new: true, session }
        )
          .select("_id tenantId")
          .lean();
      });
    } catch (err) {
      if (err instanceof BatchMaintenanceError) return;
      if (!isUncertainCommit(err)) throw err;
      // the claim may or may not have committed: reconciled by its claim id, never assumed either way
      next = await BatchDetail.findOne({ processingClaimId: myClaim, batchStatus: "processing_in_progress", ...MAINTENANCE_FENCE })
        .select("_id tenantId recoveryAttempts recoveryState")
        .read("primary")
        .lean();
      logger.warn({ found: Boolean(next) }, "[BatchCron] claim outcome uncertain; reconciled by claim id");
    }
    if (next?.resumed) {
      logger.warn({ alert: "BATCH_RECOVERY_RESUMED", batchDetailId: String(next._id), attempt: next.recoveryAttempts, kind: next.recoveryKind ?? null }, "[BatchCron] resuming an interrupted protocol-2 batch");
    }
    if (!next) return;
    runningClaim = myClaim;
  } catch (error) {
    logger.error({ err: error.message }, "[BatchCron] tick failed");
    return;
  } finally {
    ticking = false;
  }

  if (!next || runningClaim !== myClaim) return;
  try {
    const batchId = String(next._id);
    runningRun = runBatchProcessing(batchId, next.tenantId || null, {
      alreadyClaimed: true,
      claimId: myClaim,
    });
    const result = await runningRun;
    if (!result.success) {
      logger.warn(
        { batchDetailId: batchId, message: result.message },
        "[BatchCron] batch processing failed"
      );
    }
  } catch (error) {
    logger.error({ err: error.message }, "[BatchCron] run failed");
  } finally {
    if (runningClaim === myClaim) {
      runningClaim = null;
      runningRun = null;
    }
  }
}

export function startBatchProcessingCron() {
  if (timer) return;
  const intervalMs = Math.max(
    1000,
    parseInt(process.env.BATCH_PROCESS_CRON_INTERVAL_MS || "", 10) ||
      DEFAULT_INTERVAL_MS
  );
  timer = setInterval(tick, intervalMs);
  logger.info({ intervalMs }, "[BatchCron] started");
}

export function stopBatchProcessingCron() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  logger.info("[BatchCron] stopped");
}

/**
 * Graceful shutdown (c2): stop claiming, ask the running batch to stop at its next payment boundary and
 * wait for it (at most timeoutMs). The stopped batch gets a guarded retry after the restart.
 */
export async function drainBatchProcessing({ timeoutMs = 15000 } = {}) {
  stopBatchProcessingCron();
  requestBatchShutdown();
  const run = runningRun;
  if (!run) return { drained: true, running: false };
  let timedOut = false;
  await Promise.race([
    run.catch(() => null),
    new Promise((r) => setTimeout(() => { timedOut = true; r(); }, timeoutMs).unref?.()),
  ]);
  logger.info({ timedOut }, "[BatchCron] drained the running batch for shutdown");
  return { drained: !timedOut, running: true };
}
