import mongoose from "mongoose";

const { Schema } = mongoose;

// Persistent, tenant-scoped idempotency keys (P0 fix, 2026-12-28; first used by Manual Payment
// Entry, POST /batch-details/add-profile). One row per (tenantId, scope, key): the unique index
// makes a second claim of the same key a duplicate-key error, and the row records what the key was
// first used for (`fingerprint`), so the same key with different details is refused instead of
// replayed. Rows are kept (no TTL): a retry days later still finds its key. The write the key
// protects carries the key itself (e.g. batchPayments[].idempotencyKey) and is conditional on it,
// so a crash between the claim and the write is recovered by simply retrying.
const IdempotencyRecordSchema = new Schema(
  {
    tenantId: { type: String, required: true },
    scope: { type: String, required: true },
    key: { type: String, required: true },
    fingerprint: { type: Schema.Types.Mixed, required: true },
    status: { type: String, enum: ["pending", "completed"], required: true, default: "pending" },
    createdBy: { type: String, default: null },
  },
  { collection: "idempotencyRecords", strict: "throw", timestamps: true, versionKey: false },
);
IdempotencyRecordSchema.index({ tenantId: 1, scope: 1, key: 1 }, { unique: true });

export default mongoose.models.IdempotencyRecord || mongoose.model("IdempotencyRecord", IdempotencyRecordSchema);
