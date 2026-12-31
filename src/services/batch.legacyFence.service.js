// Legacy fence (owner 2026-12-31: "the legacy rollback image must not be allowed to process new work").
// docs/design/BATCH_MAINTENANCE_LOCK.md section 7. A DATABASE CONFIGURATION CHANGE: a collection validator on
// batchdetails (collMod), installed only by the maintenance procedure, only while the lock is held, never by the
// service (no service start, connectDB or index path touches it). Applying it on any environment needs its own
// approval.
//
// Why a validator: the rollback image does not know the guard or the stamp, and any state inside a document that
// it refuses (queued, processing, ...) it also claims, or it queues unknown statuses. A validator is enforced by
// the server on every client's insert and update, whatever image sent it.
//
// The rule, for every inserted or updated batch document (validationLevel "strict", validationAction "error"):
//   maintenanceLockId equals the lock id  AND  batchStatus is not queued / processing / processing_in_progress
// So, while it is installed:
//   - a new batch (any image) is refused: it carries no stamp;
//   - queueing (pending -> queued) and every claim (-> processing_in_progress) are refused: the image's FIRST
//     write of any processing path, so it posts nothing; its lease recovery finds nothing (frozen before);
//   - edits of a pending batch (add a payment, exclude, resolve) and the freeze's writes (failed + marker) pass;
//   - deletes are not validated by MongoDB: the rollback image can still delete a pending batch (no posting).
// Install refuses unless the lock is held under the id, no batch document violates the rule (queued batches are
// returned by requeue-queued first; in-progress ones frozen by the freeze), and no other validator exists.
// Removal restores the options recorded at install and refuses when the validator is not this fence.
// release refuses while a fence is installed.
import mongoose from "mongoose";
import BatchDetail from "../models/batch.detail.model.js";
import BatchMaintenanceGuard, { MAINTENANCE_GUARD_ID } from "../models/batchMaintenanceGuard.model.js";
import { readMaintenanceState } from "./batch.maintenance.service.js";

export const FENCED_STATUSES = Object.freeze(["queued", "processing", "processing_in_progress"]);
export const fenceRule = (lockId) => ({ $and: [{ maintenanceLockId: lockId }, { batchStatus: { $nin: [...FENCED_STATUSES] } }] });

const collName = () => BatchDetail.collection.collectionName;

async function collectionOptions() {
  const [info] = await mongoose.connection.db.listCollections({ name: collName() }).toArray();
  return info?.options || {};
}

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Read only: is a fence installed, and is it this lock's. */
export async function legacyFenceStatus() {
  const o = await collectionOptions();
  const validator = o.validator || null;
  const g = await BatchMaintenanceGuard.collection.findOne({ _id: MAINTENANCE_GUARD_ID }, { projection: { legacyFence: 1 } });
  return {
    validatorPresent: validator != null && Object.keys(validator).length > 0,
    fenceLockId: g?.legacyFence?.lockId ?? null,
    isFence: g?.legacyFence?.lockId != null && sameJson(validator, fenceRule(g.legacyFence.lockId)),
    validationLevel: o.validationLevel ?? null,
    validationAction: o.validationAction ?? null,
  };
}

export async function fenceLegacy({ lockId, by, apply = false, now = new Date() }) {
  const m = await readMaintenanceState();
  if (!(lockId && m.state === "locked" && m.lockId === lockId)) {
    return { ok: false, reason: `batch maintenance is not locked under ${lockId || "(no --lock-id)"} (state ${m.state})` };
  }
  const before = await collectionOptions();
  const rule = fenceRule(lockId);
  if (before.validator && Object.keys(before.validator).length) {
    if (sameJson(before.validator, rule)) return { ok: true, alreadyFenced: true };
    return { ok: false, reason: "batchdetails already has a validator that is not this fence: never replaced" };
  }
  const violating = await BatchDetail.collection.countDocuments({ $nor: [rule] });
  const byStatus = await BatchDetail.collection
    .aggregate([{ $match: { $nor: [rule] } }, { $group: { _id: { status: "$batchStatus", stamped: { $eq: ["$maintenanceLockId", lockId] } }, n: { $sum: 1 } } }])
    .toArray();
  const counts = { violating, byStatus: byStatus.map((x) => ({ status: x._id.status ?? null, stamped: x._id.stamped, n: x.n })) };
  if (violating > 0) return { ok: false, reason: `${violating} batch document(s) would violate the fence (queued: run requeue-queued; in progress: the freeze; not stamped: lock again)`, ...counts };
  if (!apply) return { ok: true, dryRun: true, ...counts };
  // the options to restore at removal, recorded before the change
  const g = await BatchMaintenanceGuard.collection.updateOne(
    { _id: MAINTENANCE_GUARD_ID, state: "locked", lockId },
    {
      $set: { legacyFence: { lockId, at: now, by: by || null, restore: { validationLevel: before.validationLevel ?? "strict", validationAction: before.validationAction ?? "error" } } },
      $push: { history: { at: now, from: "locked", to: "locked", lockId, by: by || null, reason: "legacy fence installed" } },
    },
    { writeConcern: { w: "majority" } }
  );
  if (g.matchedCount !== 1) return { ok: false, reason: "the guard changed meanwhile; nothing changed" };
  await mongoose.connection.db.command({ collMod: collName(), validator: rule, validationLevel: "strict", validationAction: "error" });
  return { ok: true, installed: true, ...counts };
}

export async function unfenceLegacy({ lockId, by, apply = false, now = new Date() }) {
  const m = await readMaintenanceState();
  if (!(lockId && m.state === "locked" && m.lockId === lockId)) {
    return { ok: false, reason: `batch maintenance is not locked under ${lockId || "(no --lock-id)"} (state ${m.state})` };
  }
  const o = await collectionOptions();
  const g = await BatchMaintenanceGuard.collection.findOne({ _id: MAINTENANCE_GUARD_ID }, { projection: { legacyFence: 1 } });
  const hasValidator = o.validator && Object.keys(o.validator).length > 0;
  if (!hasValidator) {
    if (apply && g?.legacyFence) await BatchMaintenanceGuard.collection.updateOne({ _id: MAINTENANCE_GUARD_ID, lockId }, { $unset: { legacyFence: "" } });
    return { ok: true, alreadyRemoved: true };
  }
  if (!sameJson(o.validator, fenceRule(lockId))) return { ok: false, reason: "the batchdetails validator is not this lock's fence: never removed here" };
  if (!apply) return { ok: true, dryRun: true };
  const restore = g?.legacyFence?.restore || { validationLevel: "strict", validationAction: "error" };
  await mongoose.connection.db.command({ collMod: collName(), validator: {}, validationLevel: restore.validationLevel, validationAction: restore.validationAction });
  await BatchMaintenanceGuard.collection.updateOne(
    { _id: MAINTENANCE_GUARD_ID, lockId },
    { $unset: { legacyFence: "" }, $push: { history: { at: now, from: "locked", to: "locked", lockId, by: by || null, reason: "legacy fence removed" } } },
    { writeConcern: { w: "majority" } }
  );
  return { ok: true, removed: true };
}
