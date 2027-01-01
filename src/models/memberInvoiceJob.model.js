import mongoose from "mongoose";

const { Schema } = mongoose;

// Durable membership invoice jobs (D5, P1 financial release blocker, owner 2027-01-01). The
// members.subscription.current.updated.v1 handler stores one job per membership invoice BEFORE it prices or posts
// anything, and the message is acknowledged only once the job is stored: from then on the job, not the broker message
// and not the middleware's in-memory retry timer, owns posting the invoice. Before this, a failure that was not a
// duplicate (ledger unavailable, a database error while pricing or posting) was logged and acknowledged, so the
// invoice was never posted and nothing retried it. Same mechanism as the event-cancellation refund jobs
// (eventRefundJob.model.js, #78): an in-service sweep retries a job that did not complete, on a schedule stored here,
// until the invoice exists, or freezes it for finance review.
// One job per invoice: {tenantId, invoiceKey} is unique (invoiceKey = the applicationId, or SUB-<subscriptionId>,
// the key the invoice docNo carries); created explicitly (autoIndex is off in production), so a redelivered,
// duplicated or replayed message finds the job and adds no second invoice. The posting date, and with it the
// docNo (INV-<year>-<invoiceKey>) and the pricing reference date, are fixed when the job is stored, so a retry or
// a takeover after a year end posts under the same docNo.
const HistorySchema = new Schema(
  {
    at: { type: Date, required: true },
    attempt: { type: Number, default: 0 },
    outcome: { type: String, required: true }, // accepted | completed | retry | frozen:<code>
    detail: { type: String, default: null },
  },
  { _id: false },
);

const MemberInvoiceJobSchema = new Schema(
  {
    tenantId: { type: String, required: true },
    invoiceKey: { type: String, required: true },
    // D8: the store also carries category-change adjustments (invoiceKey CATCHG-<subscriptionId>-<adjustmentKey>)
    kind: { type: String, enum: ["membership_invoice", "category_change"], default: "membership_invoice" },
    categoryChange: { type: Schema.Types.Mixed, default: null }, // previous/new category and start dates, docNoBase
    applicationId: { type: String, default: null },
    subscriptionId: { type: String, default: null },
    memberId: { type: String, default: null }, // the membership number
    profileId: { type: String, default: null },
    messageEventId: { type: String, default: null }, // the envelope id of the message that created the job
    // the inputs of the invoice, as the first message carried them (only what pricing and posting read)
    categoryName: { type: String, default: null },
    dateJoined: { type: String, default: null }, // YYYY-MM-DD
    subscriptionDetails: {
      dateJoined: { type: String, default: null },
      submissionDate: { type: String, default: null },
      applicationDate: { type: String, default: null },
    },
    postingDate: { type: String, required: true }, // YYYY-MM-DD, fixed at intake
    docNo: { type: String, required: true }, // INV-<year of postingDate>-<invoiceKey>
    // pending: waiting for its (first or next) attempt at nextAttemptAt; processing: claimed by claimId;
    // completed: the invoice exists, or none is due (outcome says which); review: frozen for finance
    status: { type: String, enum: ["pending", "processing", "completed", "review"], default: "pending" },
    attempts: { type: Number, default: 0 }, // attempts begun (counted at the claim)
    nextAttemptAt: { type: Date, default: () => new Date() },
    claimId: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    // D7: set while no catalogue price exists (the first time it was found missing); cleared when the invoice posts
    awaitingPricingSince: { type: Date, default: null },
    pricingAlertedAt: { type: Date, default: null }, // the last MEMBER_INVOICE_PRICING_MISSING alert
    outcome: {
      result: { type: String, default: null }, // invoiced | already_invoiced | no_fee; category_change: posted | no_amount
      docNo: { type: String, default: null },
      annualFee: { type: Number, default: null }, // cents
    },
    completedAt: { type: Date, default: null },
    frozenAt: { type: Date, default: null },
    frozenCode: { type: String, default: null },
    history: { type: [HistorySchema], default: [] },
  },
  { timestamps: true, collection: "memberinvoicejobs" },
);

export const MEMBER_INVOICE_JOB_INDEX = "tenant_invoiceKey_unique";
const JOB_KEY_SPEC = { tenantId: 1, invoiceKey: 1 };
const JOB_KEY_OPTS = { name: MEMBER_INVOICE_JOB_INDEX, unique: true };
MemberInvoiceJobSchema.index(JOB_KEY_SPEC, JOB_KEY_OPTS);
export const MEMBER_INVOICE_JOB_DUE_INDEX = "status_nextAttemptAt";
const JOB_DUE_SPEC = { status: 1, nextAttemptAt: 1 };
MemberInvoiceJobSchema.index(JOB_DUE_SPEC, { name: MEMBER_INVOICE_JOB_DUE_INDEX });

const MemberInvoiceJob =
  mongoose.models.MemberInvoiceJob || mongoose.model("MemberInvoiceJob", MemberInvoiceJobSchema);
export default MemberInvoiceJob;

let jobIndexReady = false;
let jobIndexPending = null;
/**
 * Creates (if missing) and confirms the unique {tenantId, invoiceKey} job index and the due-job index. Cached once
 * confirmed; a failure is not cached (the next call tries again).
 */
export async function ensureMemberInvoiceJobIndexes() {
  if (jobIndexReady) return true;
  if (!jobIndexPending) {
    jobIndexPending = (async () => {
      await MemberInvoiceJob.collection.createIndex(JOB_KEY_SPEC, JOB_KEY_OPTS);
      await MemberInvoiceJob.collection.createIndex(JOB_DUE_SPEC, { name: MEMBER_INVOICE_JOB_DUE_INDEX });
      const idx = await MemberInvoiceJob.collection.indexes();
      jobIndexReady = idx.some((i) => i.unique === true && JSON.stringify(i.key) === JSON.stringify(JOB_KEY_SPEC));
      return jobIndexReady;
    })().finally(() => {
      jobIndexPending = null;
    });
  }
  return jobIndexPending;
}
