// Batch maintenance guard (owner 2026-12-30: the rollback must enforce quiescence; batch creation, queueing and
// claims are prevented atomically, including requests already in flight). ONE document, _id "batch-processing".
//
//   state "open"      normal operation
//   state "draining"  maintenance begun: nothing is created, queued or claimed; a running batch stops at its next
//                     payment boundary; each service instance acknowledges when nothing of it is running
//   state "locked"    every batch document carries the lock's stamp (maintenanceLockId), so no batch write of the
//                     current code can apply to it (batch.detail.model.js)
//
// Every creation, queueing and claim runs in a transaction whose first write is a conditional update of this
// document (state "open"), so it serialises with a transition: it commits before the transition (and is then
// visible to everything after it) or fails. A missing document is treated as not open (fail closed).
// The collection is new with this change: the service creates the document at startup
// (ensureMaintenanceGuard, state "open" on insert only), declared in the deploy plan. autoCreate/autoIndex are
// off so nothing else creates collections or indexes.
import mongoose from "mongoose";

export const MAINTENANCE_GUARD_ID = "batch-processing";

const BatchMaintenanceGuardSchema = new mongoose.Schema(
  {
    _id: { type: String },
    state: { type: String, enum: ["open", "draining", "locked"], required: true },
    lockId: { type: String, default: null },
    since: { type: Date, default: null },
    by: { type: String, default: null },
    reason: { type: String, default: null },
    // bumped by every transition and by every guarded entry (creation, queueing, claim)
    version: { type: Number, default: 0 },
    entrySeq: { type: Number, default: 0 },
    // per service instance: { at, lockId, running } written while draining or locked
    acks: { type: mongoose.Schema.Types.Mixed, default: {} },
    history: {
      type: [{ _id: false, at: Date, from: String, to: String, lockId: String, by: String, reason: String }],
      default: [],
    },
  },
  { collection: "batchMaintenanceGuards", timestamps: true, versionKey: false, autoCreate: false, autoIndex: false }
);

const BatchMaintenanceGuard = mongoose.model("BatchMaintenanceGuard", BatchMaintenanceGuardSchema);
export default BatchMaintenanceGuard;
