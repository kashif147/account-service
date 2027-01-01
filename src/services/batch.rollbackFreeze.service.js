// Freeze before running an earlier image (docs/design/BATCH_POSTING_ROLLBACK_PLAN.md 3.2; owner 2026-12-30).
// Run only with the service stopped, after the drain (3.1), and only for an approved rollback. Each batch
// gets ONE compare-and-set on the state it was read in; nothing is reversed, deleted or corrected.
// - validation_failed (nothing posted by construction): gets the permanent processingFailedAt marker, so no
//   image can queue it again; it can no longer be reset (finance creates a new batch).
// - a protocol-2 batch processing_in_progress (waiting for a guarded retry, resuming, or interrupted and not
//   yet classified): failed + marker + requiresReconciliation; its posting state stays as the record.
// - a batch processing_in_progress under the old protocol means the drain is incomplete: counted, never
//   touched, and --apply refuses (fail closed).
// Races (owner 2026-12-30: the freeze must not race active workers or newly submitted batches). The script
// cannot stop the service, so it proves the database is quiet and refuses otherwise. Before anything changes:
// no batch may be in progress with progress inside the lease, unless it waits for its retry (a live worker), and no write
// may reach batchdetails or batchPaymentPostings during a quiet window (an active worker or a new submission):
// otherwise refused, nothing changed. After the freeze, a second quiet window: any write since the freeze makes
// the run incomplete (no receipt). The window is at least two cron intervals of this process's configuration.
// The result holds counts only (no member, payment or amount data), for the receipt.
// Enforced quiescence (owner 2026-12-30): --apply refuses unless batch maintenance is LOCKED under the given lock id
// (scripts/batch-maintenance.js begin + lock): nothing of the current code can then create, queue, claim or write a
// batch, and every batch carries the lock's stamp. The freeze writes through the raw driver with that stamp in each
// filter (the model's fence refuses every write to a stamped batch, by design). The quiet windows remain, for a
// writer that does not know the lock (an earlier image, a script).
import BatchDetail from "../models/batch.detail.model.js";
import { readMaintenanceState } from "./batch.maintenance.service.js";
import BatchPaymentPosting from "../models/batchPaymentPosting.model.js";
import { batchProcessLeaseMs } from "./batch.recovery.service.js";

export const DEFAULT_QUIET_MS = 90 * 1000;
export function minQuietMs() {
  const v = parseInt(process.env.BATCH_PROCESS_CRON_INTERVAL_MS || "", 10);
  return 2 * (Number.isFinite(v) && v > 0 ? v : 30 * 1000);
}

// write watermark of the two collections a worker or a submission writes (raw driver: all tenants)
export async function writeWatermark() {
  const mark = async (M) => {
    const [last] = await M.collection.find({}, { projection: { updatedAt: 1 } }).sort({ updatedAt: -1 }).limit(1).toArray();
    return { count: await M.collection.countDocuments({}), lastUpdatedAt: last?.updatedAt ? new Date(last.updatedAt).toISOString() : null };
  };
  return { batches: await mark(BatchDetail), postings: await mark(BatchPaymentPosting) };
}
const sameMark = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const ROLLBACK_FREEZE_PREFIX = "ROLLBACK_FREEZE";
const VALIDATION_REASON = `${ROLLBACK_FREEZE_PREFIX}: validation-failed batch frozen before running an earlier image; nothing of it was posted. Create a new batch instead.`;

const inProgress = { isDeleted: false, batchStatus: "processing_in_progress", processingFailedAt: null };

export async function rollbackFreeze({ apply = false, lockId = null, now = new Date(), quietMs = DEFAULT_QUIET_MS, onPhase = () => {} } = {}) {
  if (!(quietMs >= minQuietMs())) throw new Error(`quiet window ${quietMs} ms is shorter than two cron intervals (${minQuietMs()} ms)`);
  const m = await readMaintenanceState();
  const result = {
    apply,
    maintenance: { state: m.state, lockId: m.lockId ?? null },
    at: now.toISOString(),
    quietMs,
    activeWorkers: 0,
    quietBefore: null,
    quietAfter: null,
    validationFailed: { found: 0, frozen: 0, changedMeanwhile: 0 },
    protocol2InProgress: { found: 0, frozen: 0, changedMeanwhile: 0, waitingForRetry: 0, resuming: 0 },
    legacyInProgress: 0,
    queued: 0,
    refused: null,
  };
  if (apply && !(lockId && m.state === "locked" && m.lockId === lockId)) {
    result.refused = `batch maintenance is not locked under ${lockId || "(no --lock-id)"} (state ${m.state}): begin and lock it first (scripts/batch-maintenance.js); nothing changed`;
    return result;
  }
  const stamped = apply ? { maintenanceLockId: lockId } : {};
  const m0 = await writeWatermark(); // the window starts at this baseline, then it is announced
  onPhase("quiet-before");
  await wait(quietMs);
  result.quietBefore = sameMark(m0, await writeWatermark());
  // a live worker (counted after the window, so one that started during it counts too): progress inside the
  // lease on a batch not waiting for its retry. A resuming batch whose progress is older is a dead worker's.
  const leaseStart = new Date(Date.now() - batchProcessLeaseMs());
  result.activeWorkers = await BatchDetail.countDocuments({ ...inProgress, recoveryState: { $ne: "pending" }, processingProgressAt: { $gt: leaseStart } });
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
  if (result.activeWorkers > 0) {
    result.refused = `${result.activeWorkers} batch(es) being processed now (progress inside the lease): stop the service and let the lease pass; nothing changed`;
    return result;
  }
  if (!result.quietBefore) {
    result.refused = "batch data changed during the quiet window (an active worker or a new submission): stop the service; nothing changed";
    return result;
  }
  if (legacy > 0) {
    result.refused = `${legacy} batch(es) in progress under the old protocol: the drain is incomplete; nothing changed`;
    return result;
  }
  // proposal A: the earlier image claims every queued batch, so none may remain (requeue-queued first)
  if (result.queued > 0) {
    result.refused = `${result.queued} queued batch(es): an earlier image would process them; run "batch-maintenance.js requeue-queued" first (only batches with no posting traces are returned to pending); nothing changed`;
    return result;
  }

  for (const b of vf) {
    const r = await BatchDetail.collection.updateOne(
      { _id: b._id, isDeleted: false, batchStatus: "validation_failed", processingFailedAt: null, validationFailedAt: b.validationFailedAt ?? null, ...stamped },
      { $set: { processingFailedAt: now, processingFailureReason: VALIDATION_REASON, updatedAt: now } }
    );
    if (r.matchedCount === 1) result.validationFailed.frozen += 1;
    else result.validationFailed.changedMeanwhile += 1;
  }
  for (const b of p2) {
    const posted = await BatchPaymentPosting.countDocuments({ tenantId: String(b.tenantId), batchDetailId: String(b._id), state: "posted" });
    const r = await BatchDetail.collection.updateOne(
      {
        _id: b._id,
        ...inProgress,
        postingProtocol: 2,
        processingClaimId: b.processingClaimId ?? null,
        processingProgressAt: b.processingProgressAt ?? null,
        ...stamped,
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
          updatedAt: now,
        },
        $push: { recoveryHistory: { at: now, attempt: 0, cause: ROLLBACK_FREEZE_PREFIX, outcome: "frozen" } },
      }
    );
    if (r.matchedCount === 1) result.protocol2InProgress.frozen += 1;
    else result.protocol2InProgress.changedMeanwhile += 1;
  }
  // nothing may write after the freeze either (a worker, or a batch submitted meanwhile)
  const m1 = await writeWatermark();
  onPhase("quiet-after");
  await wait(quietMs);
  result.quietAfter = sameMark(m1, await writeWatermark());
  return result;
}
