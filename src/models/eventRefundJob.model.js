import mongoose from "mongoose";

const { Schema } = mongoose;

// Durable event-cancellation refund jobs (D2 follow-up, owner 2026-12-31). The events.event.cancelled.v1
// handler records one job per payment BEFORE any effect (Stripe call, Refund, ledger entry) and acknowledges
// the message only once every candidate's job is stored: from then on the job, not the broker message and not
// the middleware's in-memory retry timer, owns completing the refund. An in-service sweep
// (services/eventRefundRecovery.service.js) retries a job that did not complete, on a schedule stored here,
// until the refund, its payment status and its ledger entry are all done, or freezes it for finance review.
// One job per payment: {tenantId, paymentId} is unique (created explicitly: autoIndex is off in production),
// so a redelivered, duplicated or dead-letter-replayed message finds the job and adds no work.
const HistorySchema = new Schema(
  {
    at: { type: Date, required: true },
    attempt: { type: Number, default: 0 },
    outcome: { type: String, required: true }, // claimed | completed | retry | frozen:<code>
    detail: { type: String, default: null },
  },
  { _id: false },
);

const EventRefundJobSchema = new Schema(
  {
    tenantId: { type: String, required: true },
    paymentId: { type: String, required: true },
    registrationId: { type: String, default: null },
    eventId: { type: String, default: null }, // the cancelled event
    messageEventId: { type: String, default: null }, // the envelope id of the message that created the job
    candidateAmount: { type: Number, default: null }, // as received; never used as the refund amount
    // pending: waiting for its (first or next) attempt at nextAttemptAt; processing: claimed by claimId;
    // completed: done (outcome says how); review: frozen for finance (attempts exhausted or inconsistent)
    status: { type: String, enum: ["pending", "processing", "completed", "review"], default: "pending" },
    attempts: { type: Number, default: 0 }, // attempts begun (counted at the claim)
    nextAttemptAt: { type: Date, default: () => new Date() },
    claimId: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    outcome: {
      result: { type: String, default: null }, // refunded | skipped | gl_failed
      reason: { type: String, default: null },
      refundId: { type: String, default: null },
      glDocNo: { type: String, default: null },
    },
    completedAt: { type: Date, default: null },
    frozenAt: { type: Date, default: null },
    frozenCode: { type: String, default: null },
    history: { type: [HistorySchema], default: [] },
  },
  { timestamps: true, collection: "eventrefundjobs" },
);

export const EVENT_REFUND_JOB_INDEX = "tenant_paymentId_unique";
const JOB_KEY_SPEC = { tenantId: 1, paymentId: 1 };
const JOB_KEY_OPTS = { name: EVENT_REFUND_JOB_INDEX, unique: true };
EventRefundJobSchema.index(JOB_KEY_SPEC, JOB_KEY_OPTS);
export const EVENT_REFUND_JOB_DUE_INDEX = "status_nextAttemptAt";
const JOB_DUE_SPEC = { status: 1, nextAttemptAt: 1 };
EventRefundJobSchema.index(JOB_DUE_SPEC, { name: EVENT_REFUND_JOB_DUE_INDEX });

const EventRefundJob = mongoose.models.EventRefundJob || mongoose.model("EventRefundJob", EventRefundJobSchema);
export default EventRefundJob;

let jobIndexReady = false;
let jobIndexPending = null;
/**
 * Creates (if missing) and confirms the unique {tenantId, paymentId} job index and the due-job index. Cached
 * once confirmed; a failure is not cached (the next call tries again).
 */
export async function ensureEventRefundJobIndexes() {
  if (jobIndexReady) return true;
  if (!jobIndexPending) {
    jobIndexPending = (async () => {
      await EventRefundJob.collection.createIndex(JOB_KEY_SPEC, JOB_KEY_OPTS);
      await EventRefundJob.collection.createIndex(JOB_DUE_SPEC, { name: EVENT_REFUND_JOB_DUE_INDEX });
      const idx = await EventRefundJob.collection.indexes();
      jobIndexReady = idx.some((i) => i.unique === true && JSON.stringify(i.key) === JSON.stringify(JOB_KEY_SPEC));
      return jobIndexReady;
    })().finally(() => {
      jobIndexPending = null;
    });
  }
  return jobIndexPending;
}
