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
    // pending -> completed (the protected write is final) or pending -> released (it never happened
    // and the key is retired for good; see addPaymentToBatch). Both moves are compare-and-set on
    // status + claimId, so exactly one wins.
    status: { type: String, enum: ["pending", "completed", "released"], required: true, default: "pending" },
    // identifies the request (and its same-details retries) that made the claim
    claimId: { type: String, default: null },
    createdBy: { type: String, default: null },
  },
  { collection: "idempotencyRecords", strict: "throw", timestamps: true, versionKey: false },
);
IdempotencyRecordSchema.index({ tenantId: 1, scope: 1, key: 1 }, { unique: true });

const IdempotencyRecord =
  mongoose.models.IdempotencyRecord || mongoose.model("IdempotencyRecord", IdempotencyRecordSchema);
export default IdempotencyRecord;

// Fail-closed readiness: the unique index IS the duplicate check, so writes that rely on it must
// not run until it is confirmed to exist (the HTTP server starts listening before connectDB ends,
// and autoIndex is off in production). ensureIdempotencyIndexes() creates it and confirms it from
// the server's own index list; callers check isIdempotencyStoreReady() and refuse (503) otherwise.
let ready = false;
let pending = null;
export function isIdempotencyStoreReady() {
  return ready;
}
export async function ensureIdempotencyIndexes() {
  if (ready) return true;
  if (!pending) {
    pending = (async () => {
      await IdempotencyRecord.createIndexes();
      const idx = await IdempotencyRecord.collection.indexes();
      ready = idx.some(
        (i) => i.unique === true && JSON.stringify(i.key) === JSON.stringify({ tenantId: 1, scope: 1, key: 1 }),
      );
      return ready;
    })().finally(() => {
      pending = null;
    });
  }
  return pending;
}
