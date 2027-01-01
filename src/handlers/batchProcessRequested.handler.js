// batch.process.requested.v1 consumer (D4, P2, 2026-12-31). The batch job publishes the batch's own
// batch.process.completed.v1 (services/batch.process.job.service.js: processed, stopped / frozen,
// validation failed; guarded recovery: exhausted), in the shape notification-service reads (`status`). The
// consumer used to publish a second completion after every run, without `status`, which notification-service
// shows as "Batch processing completed": a duplicate for a processed batch, and a false "completed" for a run that
// was interrupted and handed to guarded recovery, refused (not ready, tenant mismatch, not found) or found the
// batch already processed. The consumer now publishes nothing itself; the job's events are the only completion.
// (Nothing publishes batch.process.requested.v1 today - the live path is the cron - so this was latent.)
import { runBatchProcessing } from "../services/batch.process.job.service.js";
import { resolveLedgerEventTenant } from "../helpers/eventTenant.js";
import logger from "../config/logger.js";

const DEFERRED_CODES = new Set(["BATCH_MAINTENANCE", "BATCH_OUTCOME_UNCERTAIN", "BATCH_SHUTDOWN_DEFERRED"]);

export async function handleBatchProcessRequested(payload, { run = runBatchProcessing, log = logger, eventType = "batch.process.requested.v1" } = {}) {
  const data = payload?.data || payload || {};
  const { batchDetailId } = data;
  // Envelope tenant canonical; mismatch with data.tenantId is quarantined (throws).
  // runBatchProcessing additionally refuses a tenant that differs from the batch's own.
  const tenantId = resolveLedgerEventTenant(payload, { logger: log, eventType });
  if (!batchDetailId) {
    log.error("[BatchProcess] Missing batchDetailId in payload");
    return { outcome: "invalid" };
  }
  const result = await run(batchDetailId, tenantId || null, {});
  if (DEFERRED_CODES.has(result?.code)) {
    // deferred, not failed: nothing of this run was claimed and the batch stays as it is
    log.warn({ batchDetailId, code: result.code, alert: "BATCH_MAINTENANCE" }, "[BatchProcess] deferred: batch maintenance in progress");
    return { outcome: "deferred", result };
  }
  if (result?.code === "LEDGER_INTEGRITY_UNCONFIRMED") {
    log.error({ batchDetailId, alert: "LEDGER_INTEGRITY_UNCONFIRMED" }, "[BatchProcess] deferred: ledger integrity not confirmed");
    return { outcome: "deferred", result };
  }
  if (result?.recoveryScheduled || result?.maintenanceDeferred) {
    log.warn({ batchDetailId, attempt: result.recoveryAttempt ?? null }, "[BatchProcess] interrupted: guarded recovery resumes the batch (no completion notice)");
    return { outcome: "recovery", result };
  }
  if (result?.success) {
    log.info({ batchDetailId, processed: result.processed, failed: result.failed, message: result.message }, "[BatchProcess] run finished");
  } else {
    log.warn({ batchDetailId, code: result?.code ?? null, message: result?.message }, "[BatchProcess] run did not complete the batch");
  }
  return { outcome: result?.success ? "finished" : "not_completed", result };
}
