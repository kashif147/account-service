import mongoose from "mongoose";
import { tenantScopedPlugin } from "./plugins/tenantScoped.plugin.js";

const { Schema } = mongoose;

// Durable per-payment posting state of a protocol-2 batch (permanent posting protection, owner
// 2026-12-29; docs/design/BATCH_POSTING_PERMANENT_FIX.md 2.1). One row per batch payment, written in the
// SAME transaction as the payment's ledger entry, balance roll-up and journal event (state "posted"), or
// with the worker's fence when the payment is refused by validation (state "rejected"). The unique keys
// make a second posting of the same payment impossible, whichever worker or retry attempts it.
//   postingKey  bp:v2:{batchDetailId}:{paymentId}
//   docNo       batch-v2-{batchDetailId}-{paymentId}  (deterministic: the GL's unique {tenantId, docNo})
const BatchPaymentPostingSchema = new Schema(
  {
    tenantId: { type: String, required: true },
    batchDetailId: { type: String, required: true },
    paymentId: { type: String, required: true },
    postingKey: { type: String, required: true },
    state: { type: String, enum: ["posted", "rejected"], required: true },
    docNo: { type: String, default: null },
    membershipNumber: { type: String, default: null },
    amount: { type: Number, default: null },
    rowIndex: { type: Number, default: null },
    claimId: { type: String, required: true },
    reason: { type: String, default: null },
  },
  { timestamps: true, collection: "batchPaymentPostings" },
);

export const BATCH_POSTING_INDEXES = [
  { key: { tenantId: 1, postingKey: 1 }, options: { unique: true, name: "tenant_postingKey_unique" } },
  {
    key: { tenantId: 1, batchDetailId: 1, paymentId: 1 },
    options: { unique: true, name: "tenant_batch_payment_unique" },
  },
];
for (const ix of BATCH_POSTING_INDEXES) BatchPaymentPostingSchema.index(ix.key, ix.options);

BatchPaymentPostingSchema.plugin(tenantScopedPlugin, { modelName: "BatchPaymentPosting" });

export default mongoose.model("BatchPaymentPosting", BatchPaymentPostingSchema);
