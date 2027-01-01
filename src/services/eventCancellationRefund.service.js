// Automatic refund processing for events-service's events.event.cancelled.v1 -
// deliberately NOT a modification of createRefund()/payments.service.js's
// membership-oriented postJournalForRefund(): an organizer-cancelled event
// refunds the full amount the attendee actually paid, on the organizer's
// decision, with no finance-approval gate - a different concept from
// createRefund's assertRefundWithinCredit(), which caps a refund against a
// MEMBER'S CREDIT BALANCE (irrelevant here - this is reimbursing a real
// captured payment, not drawing down credit). Do not import/call
// assertRefundWithinCredit from this file.
//
// Also deliberately does NOT reuse payments.service.js's postJournalForRefund
// - that function's debit-line logic (member 2020 bucket / applicationId)
// only reverses MEMBERSHIP-domain receipts. Events/courses payments post to a
// segregated set of accounts (see handlers/eventRegistration.approval.listener.js's
// postJournalForEventPayment: clearing -> POA(2020) -> AR(1400) -> income),
// whose net effect is DR clearing / CR income - so the correct reversal here
// mirrors THAT shape (DR income / CR clearing), not the membership one.
import Payment from "../models/payment.model.js";
import Refund, { ensureEventCancellationRefundIndex } from "../models/refund.model.js";
import EventRefundJob, { ensureEventRefundJobIndexes } from "../models/eventRefundJob.model.js";
import { randomUUID } from "crypto";
import { getStripe } from "../lib/stripe.js";
import { postBalancedJournal } from "../controllers/journal.controller.js";
import logger from "../config/logger.js";

const EVENTS_CLEARING_CODE_STRIPE = "1220";
const EVENTS_CLEARING_CODE_MANUAL = "1210";
const DEFAULT_EVENTS_INCOME_CODE = "4500";
const EVENT_INCOME_CODE_BY_CATEGORY = { CPD: "4510", EVENT: "4520" };

// Real dependencies for production use - tests inject fakes for these via
// processEventCancellationRefunds's second argument instead of ESM module
// mocking (jest.unstable_mockModule isn't available on the jest version
// installed here - see eventCancellationRefund.service.test.js).
// Durable recovery (D2 follow-up, owner 2026-12-31): retry schedule after a failed attempt (attempt n waits
// RETRY_DELAYS_MS[n-1]); after the last one the job is frozen for finance. 1 + 6 attempts within about 4 hours,
// well inside Stripe's idempotency-key retention (keys are removed after at least 24 hours).
export const EVENT_REFUND_RETRY_DELAYS_MS = Object.freeze([60e3, 5 * 60e3, 15 * 60e3, 30 * 60e3, 60 * 60e3, 120 * 60e3]);
export const EVENT_REFUND_MAX_ATTEMPTS = EVENT_REFUND_RETRY_DELAYS_MS.length + 1;
export const EVENT_REFUND_JOB_LEASE_MS = 5 * 60e3; // a claim older than this (its worker died) is taken over
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const defaultDeps = {
  Payment,
  Refund,
  getStripe,
  postBalancedJournal,
  logger,
  ensureRefundKeyIndex: ensureEventCancellationRefundIndex,
  jobs: null, // the Mongo job store below (set after its definition)
  now: () => new Date(),
  sleep,
  intakeMaxWaitMs: Infinity, // production: keep the message unacknowledged until its jobs are stored
  retryDelaysMs: EVENT_REFUND_RETRY_DELAYS_MS,
  maxAttempts: EVENT_REFUND_MAX_ATTEMPTS,
  leaseMs: EVENT_REFUND_JOB_LEASE_MS,
};

// One event-cancellation Refund per payment (P0, owner 2026-12-31): the Refund carries this key under a unique
// {tenantId, eventCancellationKey} index, so of two copies of the message running at once (two instances, a
// duplicate publish, a redelivery overlapping the first run) exactly one creates the Refund; the other adopts
// it. The ledger docNo comes from that one Refund's id, so both reach the same docNo and postBalancedJournal
// returns the existing entry instead of posting again.
export const eventCancellationKey = (paymentId) => `evtcancel:${String(paymentId)}`;
const isDuplicateKey = (err) => err?.code === 11000 || err?.code === 11001;
/** A Stripe refund this handler made for the payment: by key (this version) or by event + registration (earlier
 * versions set only those), and not failed / canceled. */
function isOurStripeRefund(r, { paymentId, eventId, registrationId }) {
  if (!r || ["failed", "canceled"].includes(r.status)) return false;
  const m = r.metadata || {};
  if (m.eventCancellationKey) return m.eventCancellationKey === eventCancellationKey(paymentId);
  return m.eventId != null && String(m.eventId) === String(eventId) && m.registrationId != null && String(m.registrationId) === String(registrationId);
}

/** The event-cancellation Refund of this payment: by key, or (created before the key existed) by reason. */
function findEventCancellationRefund({ tenantId, paymentId, deps }) {
  return deps.Refund.findOne({
    tenantId,
    $or: [{ eventCancellationKey: eventCancellationKey(paymentId) }, { paymentId, "metadata.reason": "event_cancellation" }],
  }).lean();
}

/** Payment status after its refunds (idempotent): only a succeeded / partially refunded payment changes. */
async function applyPaymentRefundStatus({ tenantId, payment, deps }) {
  const refunded = await sumAlreadyRefunded({ tenantId, paymentId: payment._id, deps });
  const status = refunded < (Number(payment.amount) || 0) ? "partially_refunded" : "refunded";
  await deps.Payment.updateOne(
    { _id: payment._id, tenantId, status: { $in: ["succeeded", "partially_refunded"] } },
    { $set: { status, "audit.updatedBy": "system" } },
  );
}

/**
 * The payment already has its event-cancellation Refund (a redelivery, or a concurrent copy created it first).
 * Ledger entry posted: nothing to do. Never attempted (glStatus unset: a crash between the Refund and its
 * ledger entry, or the other copy is still posting): complete it under the same docNo, which posts it once.
 * A posting that was refused (gl_failed) is left for finance, as before (it may have been handled by hand), and so
 * is a Refund from before the key without a ledger outcome (historical: frozen for finance review).
 */
async function completeExistingRefund({ tenantId, registrationId, existing, deps }) {
  const refundId = String(existing._id);
  if (existing.glStatus === "posted") return { registrationId, refundId, skipped: true, reason: "already_refunded" };
  if (existing.glStatus === "gl_failed") return { registrationId, refundId, skipped: true, reason: "already_refunded_gl_failed", review: "EVENT_REFUND_LEDGER_REFUSED" };
  // A Refund recorded before the key existed (created by an earlier image) without a ledger outcome is historical:
  // finance may have handled it by hand, so it is reported, never posted automatically (no automatic correction of
  // historical records). Only a Refund this code created (it carries the key) is completed.
  if (!existing.eventCancellationKey) {
    deps.logger.error(
      { alert: "EVENT_REFUND_LEDGER_UNCONFIRMED", tenantId, registrationId, refundId },
      "Event cancellation refund: earlier Refund without a ledger outcome - not posted automatically, finance to review",
    );
    return { registrationId, refundId, skipped: true, reason: "already_refunded_gl_unconfirmed", review: "EVENT_REFUND_LEDGER_UNCONFIRMED" };
  }
  const payment = await deps.Payment.findOne({ _id: existing.paymentId, tenantId });
  if (!payment) {
    deps.logger.error({ tenantId, registrationId, refundId }, "Event cancellation refund: Refund without its Payment - ledger entry not completed");
    return { registrationId, refundId, skipped: true, reason: "payment_not_found" };
  }
  await applyPaymentRefundStatus({ tenantId, payment, deps });
  const { glPosted, glDocNo, glFailed } = await postEventCancellationRefundJournal({ refundDoc: existing, payment, tenantId, deps });
  deps.logger.warn({ tenantId, registrationId, refundId, glPosted }, "Event cancellation refund: existing Refund completed (no second refund)");
  return { registrationId, refundId, completedExisting: true, glPosted, glDocNo, ...(glFailed ? { review: "EVENT_REFUND_LEDGER_REFUSED" } : {}) };
}

/** Creates the Refund with the payment's key; a concurrent copy that created it first is adopted instead. */
async function createOrAdoptRefund({ tenantId, paymentId, doc, deps }) {
  try {
    return { created: await deps.Refund.create({ ...doc, eventCancellationKey: eventCancellationKey(paymentId), glStatus: "pending" }) };
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    const existing = await findEventCancellationRefund({ tenantId, paymentId, deps });
    if (!existing) throw err;
    return { existing };
  }
}

function resolveEventIncomeCode(eventCategoryCode) {
  return EVENT_INCOME_CODE_BY_CATEGORY[eventCategoryCode] || DEFAULT_EVENTS_INCOME_CODE;
}

/** Reverses the recognized revenue for a cancelled event registration - the
 * net effect of postJournalForEventPayment's three-entry posting is DR
 * clearing / CR income, so this is the exact mirror: DR income (reverse the
 * revenue) / CR clearing (cash leaving back to the payer). Doesn't reverse
 * the Stripe processing-fee entry (5100) - Stripe itself doesn't refund its
 * own fee on a charge refund, so neither does this journal. */
async function postEventCancellationRefundJournal({ refundDoc, payment, tenantId, deps }) {
  const amount = refundDoc.amount;
  const clearingCode = payment.mode === "stripe" ? EVENTS_CLEARING_CODE_STRIPE : EVENTS_CLEARING_CODE_MANUAL;
  const incomeCode = resolveEventIncomeCode(payment.eventCategoryCode);
  const base = {
    registrationId: payment.registrationId,
    profileId: payment.profileId || undefined,
    memberId: payment.memberId || undefined,
    periodBucket: "current",
    ledgerDomain: "events",
  };
  const date = new Date().toISOString().split("T")[0];

  const docNo = `RFD-EVT-${refundDoc._id}`;
  let journal;
  try {
    journal = await deps.postBalancedJournal({
      date,
      tenantId,
      profileId: payment.profileId,
      docType: "Refund",
      docNo,
      memo: `Refund - event cancelled (registration ${payment.registrationId})`,
      lines: [
        { accountCode: incomeCode, dc: "D", amount, ...base },
        { accountCode: clearingCode, dc: "C", amount, ...base },
      ],
      operation: "events_cancellation_refund_posted",
    });
  } catch (err) {
    // A definitive refusal (4xx: unknown account, unbalanced lines) will not succeed on retry: recorded as
    // gl_failed and left for finance. Anything else (503 ledger unavailable / integrity unconfirmed, a network or
    // database error) is transient: the Refund stays pending and the error is thrown, so its job retries it.
    const status = Number(err?.status);
    if (status >= 400 && status < 500) {
      deps.logger.error(
        { alert: "EVENT_REFUND_LEDGER_REFUSED", err: err?.message, code: err?.code, docNo, refundId: String(refundDoc._id) },
        "Event cancellation refund: the ledger refused the refund entry - left for finance",
      );
      await deps.Refund.updateOne({ _id: refundDoc._id, tenantId }, { $set: { glStatus: "gl_failed" } });
      return { glPosted: false, glDocNo: null, glFailed: true };
    }
    deps.logger.error({ err: err?.message, code: err?.code, docNo, refundId: String(refundDoc._id) }, "Event cancellation refund: ledger entry not posted (transient) - retried by its job");
    throw err;
  }
  if (!journal?.docNo) throw new Error(`EVENT_REFUND_LEDGER_NO_ENTRY: ${docNo}`);
  await deps.Refund.updateOne({ _id: refundDoc._id, tenantId }, { $set: { glDocNo: journal.docNo, glStatus: "posted" } });
  return { glPosted: true, glDocNo: journal.docNo };
}

/** One refund candidate from events.event.cancelled.v1's payload - see
 * event.lifecycle.publisher.js on the events-service side for the shape. */
function metadataValue(metadata, key) {
  if (!metadata) return undefined;
  if (typeof metadata.get === "function") return metadata.get(key);
  return metadata[key];
}

const EVENT_PURPOSES = new Set(["eventRegistration", "courseRegistration"]);

/** Sum of every refund already recorded against this payment (any reason). */
async function sumAlreadyRefunded({ tenantId, paymentId, deps }) {
  const agg = await deps.Refund.aggregate([
    { $match: { tenantId, paymentId } },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);
  return Number(agg?.[0]?.total) || 0;
}

/**
 * The message body is not trusted: the candidate's paymentId must resolve to a Payment in
 * the envelope tenant that belongs to THIS cancelled event's registration (Payment
 * registrationId — and metadata eventId / stripe PaymentIntent when recorded — must match).
 * Returns a skip reason, or null when the payment is a valid refund target.
 */
function paymentMismatchReason({ payment, candidate, eventId }) {
  const registrationId = candidate.registrationId != null ? String(candidate.registrationId) : "";
  if (!EVENT_PURPOSES.has(payment.purpose) && payment.ledgerDomain !== "events") {
    return "payment_not_event_registration";
  }
  if (!registrationId || !payment.registrationId || String(payment.registrationId) !== registrationId) {
    return "registration_mismatch";
  }
  const paidEventId = metadataValue(payment.metadata, "eventId");
  if (paidEventId != null && String(paidEventId) !== String(eventId)) {
    return "event_mismatch";
  }
  const candidatePi = candidate.stripePaymentIntentId;
  if (candidatePi && payment.stripe?.paymentIntentId && String(candidatePi) !== String(payment.stripe.paymentIntentId)) {
    return "payment_intent_mismatch";
  }
  return null;
}

async function refundOneCandidate({ tenantId, eventId, candidate, deps }) {
  const { registrationId, paymentId } = candidate;

  if (!paymentId) {
    deps.logger.warn({ tenantId, eventId, registrationId }, "Event cancellation refund candidate has no paymentId - skipping");
    return { registrationId, skipped: true, reason: "no_payment_id" };
  }

  // Idempotency: a redelivered events.event.cancelled.v1 (or a crash after
  // Stripe refund but before this returns) must never refund the same
  // payment twice; a Refund already recorded is completed, never repeated.
  const already = await findEventCancellationRefund({ tenantId, paymentId, deps });
  if (already) return completeExistingRefund({ tenantId, registrationId, existing: already, deps });

  const payment = await deps.Payment.findOne({ _id: paymentId, tenantId });
  if (!payment) {
    deps.logger.warn({ tenantId, eventId, registrationId, paymentId }, "Event cancellation refund: Payment not found");
    return { registrationId, skipped: true, reason: "payment_not_found" };
  }
  if (!["succeeded", "partially_refunded"].includes(payment.status)) {
    deps.logger.warn(
      { tenantId, eventId, registrationId, paymentId, status: payment.status },
      "Event cancellation refund: payment status does not allow refund - skipping",
    );
    return { registrationId, skipped: true, reason: "payment_not_refundable" };
  }

  const mismatch = paymentMismatchReason({ payment, candidate, eventId });
  if (mismatch) {
    deps.logger.warn(
      { tenantId, eventId, registrationId, paymentId, reason: mismatch },
      "Event cancellation refund: payment does not belong to this event registration - skipping",
    );
    return { registrationId, skipped: true, reason: mismatch };
  }

  // Cap at what was actually captured and not yet refunded. The payload's candidate.amount
  // is never used as the refund amount.
  const alreadyRefunded = await sumAlreadyRefunded({ tenantId, paymentId: payment._id, deps });
  const amount = Math.max(0, (Number(payment.amount) || 0) - alreadyRefunded);
  if (amount <= 0) {
    deps.logger.warn(
      { tenantId, eventId, registrationId, paymentId, alreadyRefunded },
      "Event cancellation refund: nothing left to refund on this payment - skipping",
    );
    return { registrationId, skipped: true, reason: "nothing_to_refund" };
  }
  if (candidate.amount != null && Number(candidate.amount) !== amount) {
    deps.logger.warn(
      { tenantId, eventId, registrationId, paymentId, candidateAmount: candidate.amount, refundAmount: amount },
      "Event cancellation refund: payload amount differs from refundable captured amount - using captured amount",
    );
  }
  const metadata = new Map([
    ["reason", "event_cancellation"],
    ["eventId", eventId],
    ["registrationId", registrationId],
  ]);

  let refundDoc;
  if (payment.mode === "stripe") {
    if (!payment.stripe?.paymentIntentId) {
      deps.logger.warn(
        { tenantId, eventId, registrationId, paymentId },
        "Stripe payment missing paymentIntentId - skipping refund",
      );
      return { registrationId, skipped: true, reason: "missing_payment_intent" };
    }
    const stripe = deps.getStripe();
    // A Stripe refund may exist without its Refund (a crash between the two, then a redelivery or a dead-letter
    // replay). Stripe's idempotency key returns that refund only while the key is kept (at least 24 hours), so the
    // payment intent's refunds are checked first and an event-cancellation refund found there is adopted instead
    // of asking Stripe again: no second provider refund, however late the replay.
    const listed = await stripe.refunds.list({ payment_intent: payment.stripe.paymentIntentId, limit: 100 });
    let stripeRefund = (listed?.data || []).find((r) => isOurStripeRefund(r, { paymentId, eventId, registrationId })) || null;
    if (stripeRefund) {
      deps.logger.warn({ tenantId, registrationId, paymentId, stripeRefundId: stripeRefund.id }, "Event cancellation refund: adopted an existing Stripe refund (no second refund)");
    } else {
      stripeRefund = await stripe.refunds.create(
        { payment_intent: payment.stripe.paymentIntentId, amount, metadata: { eventId, registrationId, eventCancellationKey: eventCancellationKey(paymentId) } },
        { idempotencyKey: `event-cancel-refund:${paymentId}` },
      );
    }

    const made = await createOrAdoptRefund({ tenantId, paymentId, deps, doc: {
      tenantId,
      paymentId: payment._id,
      mode: "stripe",
      ...(payment.memberId ? { memberId: payment.memberId } : {}),
      amount,
      currency: payment.currency,
      refundDate: new Date(),
      stripe: {
        refundId: stripeRefund.id,
        chargeId: stripeRefund.charge || undefined,
        paymentIntentId: payment.stripe.paymentIntentId,
      },
      memo: "Event cancelled - automatic refund",
      metadata,
    } });
    if (made.existing) return completeExistingRefund({ tenantId, registrationId, existing: made.existing, deps });
    refundDoc = made.created;

    await deps.Payment.updateOne(
      { _id: payment._id, tenantId },
      { $set: { status: alreadyRefunded + amount < payment.amount ? "partially_refunded" : "refunded", "audit.updatedBy": "system" } },
    );
  } else {
    // manual/invoice (posted, real GL revenue recognized) - external refund,
    // no Stripe API call. payoutMethod is a best-effort default (bank_transfer)
    // since events registrations don't currently record how a manual payment
    // was physically collected - finance can correct payoutMethod by hand if
    // the actual method differed.
    const made = await createOrAdoptRefund({ tenantId, paymentId, deps, doc: {
      tenantId,
      paymentId: payment._id,
      mode: "external",
      ...(payment.memberId ? { memberId: payment.memberId } : {}),
      amount,
      currency: payment.currency,
      refundDate: new Date(),
      payoutMethod: "bank_transfer",
      memo: "Event cancelled - automatic refund",
      metadata,
    } });
    if (made.existing) return completeExistingRefund({ tenantId, registrationId, existing: made.existing, deps });
    refundDoc = made.created;

    await deps.Payment.updateOne(
      { _id: payment._id, tenantId },
      { $set: { status: alreadyRefunded + amount < payment.amount ? "partially_refunded" : "refunded", "audit.updatedBy": "system" } },
    );
  }

  const { glPosted, glDocNo, glFailed } = await postEventCancellationRefundJournal({ refundDoc, payment, tenantId, deps });

  return { registrationId, refundId: refundDoc._id.toString(), glPosted, glDocNo, ...(glFailed ? { review: "EVENT_REFUND_LEDGER_REFUSED" } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// Durable refund jobs (D2 follow-up, owner 2026-12-31). The message is acknowledged only after every candidate's
// job is stored; from then on the job owns completing the refund (no reliance on the broker message or on the
// middleware's in-memory retry timer). models/eventRefundJob.model.js.

/** Mongo job store. Every state change after the claim is conditional on the claim id. */
export const mongoJobStore = {
  ensureReady: () => ensureEventRefundJobIndexes(),
  /** Stores the job of a payment unless it exists (upsert on the unique key); returns it. */
  async accept({ tenantId, paymentId, registrationId, eventId, messageEventId, candidateAmount, now }) {
    const filter = { tenantId, paymentId: String(paymentId) };
    try {
      return await EventRefundJob.findOneAndUpdate(
        filter,
        {
          $setOnInsert: {
            tenantId, paymentId: String(paymentId), registrationId: registrationId ?? null, eventId: eventId ?? null,
            messageEventId: messageEventId ?? null, candidateAmount: candidateAmount ?? null,
            status: "pending", attempts: 0, nextAttemptAt: now, history: [{ at: now, attempt: 0, outcome: "accepted" }],
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      ).lean();
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      return EventRefundJob.findOne(filter).lean(); // a concurrent copy stored it first
    }
  },
  /** Claims the job if it is due (pending and due, or processing with an expired lease). */
  claim({ jobId, tenantId, now, leaseMs, claimId }) {
    return EventRefundJob.findOneAndUpdate(
      {
        _id: jobId,
        tenantId,
        $or: [
          { status: "pending", nextAttemptAt: { $lte: now } },
          { status: "processing", claimedAt: { $lt: new Date(now.getTime() - leaseMs) } },
        ],
      },
      { $set: { status: "processing", claimId, claimedAt: now }, $inc: { attempts: 1 } },
      { new: true },
    ).lean();
  },
  async finish({ job, set, history }) {
    const r = await EventRefundJob.updateOne(
      { _id: job._id, tenantId: job.tenantId, status: "processing", claimId: job.claimId },
      { $set: { ...set, claimId: null }, $push: { history } },
    );
    return r.modifiedCount === 1;
  },
  due({ now, leaseMs, limit }) {
    return EventRefundJob.find({
      $or: [
        { status: "pending", nextAttemptAt: { $lte: now } },
        { status: "processing", claimedAt: { $lt: new Date(now.getTime() - leaseMs) } },
      ],
    })
      .sort({ nextAttemptAt: 1 })
      .limit(limit)
      .select({ _id: 1, tenantId: 1 })
      .lean();
  },
};
defaultDeps.jobs = mongoJobStore;
/** The production dependencies (tests spread and override them). */
export const defaultEventRefundDeps = defaultDeps;

/**
 * Stores one job per candidate payment. Keeps trying while the store is unavailable (the message stays
 * unacknowledged: if the process dies meanwhile, the broker redelivers it); gives up only after
 * deps.intakeMaxWaitMs (unbounded in production), by throwing.
 */
async function acceptJobs({ tenantId, eventId, messageEventId, candidates, deps }) {
  const started = Date.now();
  for (let round = 0; ; round += 1) {
    try {
      if (!(await deps.jobs.ensureReady())) throw new Error("EVENT_REFUND_JOB_INDEX_UNCONFIRMED");
      const now = deps.now();
      const jobs = [];
      for (const c of candidates) {
        jobs.push(await deps.jobs.accept({
          tenantId, paymentId: c.paymentId, registrationId: c.registrationId, eventId, messageEventId,
          candidateAmount: c.amount != null ? Number(c.amount) : null, now,
        }));
      }
      return jobs;
    } catch (err) {
      const waited = Date.now() - started;
      deps.logger.error(
        { alert: "EVENT_REFUND_INTAKE_RETRY", tenantId, eventId, round, waitedMs: waited, err: err?.message },
        "events.event.cancelled.v1: refund jobs not stored yet - message kept unacknowledged, retrying",
      );
      if (waited >= deps.intakeMaxWaitMs) throw err;
      await deps.sleep(Math.min(30e3, 1000 * 2 ** Math.min(round, 5)));
    }
  }
}

/**
 * One attempt at a job: claim it (only if due), refund, record the outcome. A thrown error is a retry (at the
 * stored schedule) until the attempts are used up, then the job is frozen for finance review. A finance-review
 * outcome of the refund itself (ledger refused, or a historical Refund with an uncertain ledger outcome) freezes
 * it at once. Never throws.
 */
export async function processEventRefundJob({ jobId, tenantId }, deps = defaultDeps) {
  const now = deps.now();
  const claimId = `evrj-${randomUUID()}`;
  let job;
  try {
    job = await deps.jobs.claim({ jobId, tenantId, now, leaseMs: deps.leaseMs, claimId });
  } catch (err) {
    deps.logger.error({ err: err?.message, jobId: String(jobId), tenantId }, "event refund job claim failed - the sweep retries it");
    return { jobId: String(jobId), error: "claim_failed" };
  }
  if (!job) return { jobId: String(jobId), skipped: true, reason: "not_due" };
  const attempt = job.attempts;
  try {
    const r = await refundOneCandidate({
      tenantId: job.tenantId,
      eventId: job.eventId,
      candidate: { registrationId: job.registrationId, paymentId: job.paymentId, amount: job.candidateAmount },
      deps,
    });
    const at = deps.now();
    const outcome = {
      result: r.review === "EVENT_REFUND_LEDGER_REFUSED" ? "gl_failed" : r.skipped ? "skipped" : "refunded",
      reason: r.reason ?? null,
      refundId: r.refundId ?? null,
      glDocNo: r.glDocNo ?? null,
    };
    // The refund's own work is done (or handed to finance). Recording that is separate: if the write fails (a
    // database blip), the outcome is NOT treated as a failed refund (which could freeze a completed refund as
    // exhausted); the claim simply expires and the next attempt finds the Refund and its ledger entry and records
    // the outcome then (idempotent). A write that matches nothing means another worker took the claim over.
    let recorded;
    try {
      if (r.review) {
        deps.logger.error({ alert: r.review, tenantId: job.tenantId, jobId: String(job._id), refundId: r.refundId }, "event refund job frozen for finance review");
        recorded = await deps.jobs.finish({ job, set: { status: "review", outcome, frozenAt: at, frozenCode: r.review, lastError: null }, history: { at, attempt, outcome: `frozen:${r.review}` } });
      } else {
        recorded = await deps.jobs.finish({ job, set: { status: "completed", outcome, completedAt: at, lastError: null }, history: { at, attempt, outcome: "completed", detail: outcome.result } });
      }
    } catch (e) {
      deps.logger.error({ err: e?.message, jobId: String(job._id), refundId: r.refundId }, "event refund job: outcome not recorded - its lease expiry re-checks it (no second refund)");
      return { ...r, jobId: String(job._id), attempt, outcomeRecorded: false };
    }
    if (!recorded) deps.logger.warn({ jobId: String(job._id), attempt }, "event refund job: claim taken over by another worker - outcome left to it");
    return { ...r, jobId: String(job._id), attempt, outcomeRecorded: recorded !== false };
  } catch (err) {
    const at = deps.now();
    const message = String(err?.message || err).slice(0, 500);
    if (attempt >= deps.maxAttempts) {
      deps.logger.error(
        { alert: "EVENT_REFUND_RECOVERY_EXHAUSTED", tenantId: job.tenantId, jobId: String(job._id), paymentId: job.paymentId, attempts: attempt, err: message },
        "event refund job: attempts used up - frozen for finance review",
      );
      await deps.jobs.finish({ job, set: { status: "review", frozenAt: at, frozenCode: "EVENT_REFUND_RECOVERY_EXHAUSTED", lastError: message }, history: { at, attempt, outcome: "frozen:EVENT_REFUND_RECOVERY_EXHAUSTED", detail: message } }).catch(() => {});
      return { registrationId: job.registrationId, jobId: String(job._id), error: "refund_failed", frozen: true, attempt };
    }
    const delay = deps.retryDelaysMs[Math.min(attempt - 1, deps.retryDelaysMs.length - 1)];
    deps.logger.warn({ tenantId: job.tenantId, jobId: String(job._id), attempt, retryInMs: delay, err: message }, "event refund job: attempt failed - retry scheduled");
    await deps.jobs.finish({ job, set: { status: "pending", nextAttemptAt: new Date(at.getTime() + delay), lastError: message }, history: { at, attempt, outcome: "retry", detail: message } }).catch((e) => {
      deps.logger.error({ err: e?.message, jobId: String(job._id) }, "event refund job: retry not recorded - its lease expiry retries it");
    });
    return { registrationId: job.registrationId, jobId: String(job._id), error: "refund_failed", retryScheduled: true, attempt };
  }
}

/** The refunds' duplicate guard (unique key index) confirmed; while it is not, no job is processed. */
async function refundGuardReady(deps) {
  try {
    return (await deps.ensureRefundKeyIndex()) === true;
  } catch (err) {
    deps.logger.error({ err: err?.message }, "event cancellation refund key index check failed");
    return false;
  }
}

/** The recovery sweep: every due job (retry due, or a claim whose worker died), oldest first. */
export async function runDueEventRefundJobs({ limit = 50 } = {}, deps = defaultDeps) {
  if (!(await refundGuardReady(deps))) {
    deps.logger.error({ alert: "EVENT_REFUND_GUARD_UNCONFIRMED" }, "event refund sweep: refund duplicate guard not confirmed - no job processed");
    return { guard: false, ran: 0, results: [] };
  }
  const due = await deps.jobs.due({ now: deps.now(), leaseMs: deps.leaseMs, limit });
  const results = [];
  for (const j of due) results.push(await processEventRefundJob({ jobId: j._id, tenantId: j.tenantId }, deps));
  return { guard: true, ran: results.length, results };
}

let sweepTimer = null;
let sweepStopped = true;
export function startEventRefundRecoveryCron({ intervalMs = Number(process.env.EVENT_REFUND_RECOVERY_INTERVAL_MS || 60e3) } = {}) {
  if (!sweepStopped) return;
  sweepStopped = false;
  const tick = async () => {
    if (sweepStopped) return;
    try {
      const r = await runDueEventRefundJobs();
      if (r.ran) logger.info({ ran: r.ran }, "event refund recovery sweep");
    } catch (err) {
      logger.error({ err: err?.message }, "event refund recovery sweep failed");
    }
    if (!sweepStopped) sweepTimer = setTimeout(tick, intervalMs);
    sweepTimer?.unref?.(); // never keeps the process alive on its own
  };
  sweepTimer = setTimeout(tick, intervalMs);
  sweepTimer.unref?.();
}
export function stopEventRefundRecoveryCron() {
  sweepStopped = true;
  if (sweepTimer) clearTimeout(sweepTimer);
  sweepTimer = null;
}

/** Entry point for the events.event.cancelled.v1 RabbitMQ handler - refunds
 * every candidate independently so one bad candidate doesn't block the rest
 * (mirrors events-service's own per-registration try/catch loop in
 * cancelEvent). `deps` defaults to the real Payment/Refund/Stripe/journal
 * modules - only ever overridden in tests. */
export async function processEventCancellationRefunds(payload, deps = defaultDeps) {
  const data = payload?.data || {};
  const { eventId, refundCandidates } = data;
  // Envelope tenant (set by rabbitmq-middleware from the producer's options.tenantId) is
  // required and authoritative; a data.tenantId that disagrees means the message is not
  // trustworthy, so nothing is refunded.
  const envelopeTenantId =
    payload?.data && payload?.tenantId != null && String(payload.tenantId).trim() !== ""
      ? String(payload.tenantId).trim()
      : null;
  const dataTenantId = data.tenantId != null ? String(data.tenantId).trim() : null;
  if (!envelopeTenantId || !eventId || !Array.isArray(refundCandidates)) {
    deps.logger.warn(
      { eventId, hasEnvelopeTenant: !!envelopeTenantId, eventMessageId: payload?.eventId },
      "events.event.cancelled.v1: malformed payload or missing envelope tenant - skipping",
    );
    return { processed: 0, results: [] };
  }
  if (dataTenantId && dataTenantId !== envelopeTenantId) {
    deps.logger.error(
      { eventId, envelopeTenantId, dataTenantId, eventMessageId: payload?.eventId },
      "events.event.cancelled.v1: data.tenantId does not match envelope tenant - refusing all refunds",
    );
    return { processed: 0, results: [], rejected: "tenant_mismatch" };
  }
  const tenantId = envelopeTenantId;

  // 1. Durable intake: one job per candidate payment, stored BEFORE any effect. The message is acknowledged
  //    (this function returns) only once all are stored; until then it keeps trying (the message stays
  //    unacknowledged, so the broker redelivers it if the process dies).
  const results = [];
  const withPayment = [];
  for (const candidate of refundCandidates) {
    if (!candidate?.paymentId) {
      deps.logger.warn({ tenantId, eventId, registrationId: candidate?.registrationId }, "Event cancellation refund candidate has no paymentId - skipping");
      results.push({ registrationId: candidate?.registrationId, skipped: true, reason: "no_payment_id" });
    } else withPayment.push(candidate);
  }
  const jobs = await acceptJobs({ tenantId, eventId, messageEventId: payload?.eventId, candidates: withPayment, deps });

  // 2. First attempt inline. Without the confirmed duplicate guard nothing is refunded now: the stored jobs wait
  //    for the sweep, which processes them once it is confirmed (fail closed, nothing thrown, nothing lost).
  if (!(await refundGuardReady(deps))) {
    deps.logger.error(
      { alert: "EVENT_REFUND_GUARD_UNCONFIRMED", tenantId, eventId, jobs: jobs.length },
      "events.event.cancelled.v1: refund duplicate guard not confirmed - jobs stored, nothing refunded yet (the sweep completes them)",
    );
    return { processed: results.length, results, accepted: jobs.length, deferred: true };
  }
  for (const job of jobs) {
    if (job.status !== "pending") {
      results.push({ registrationId: job.registrationId, jobId: String(job._id), skipped: true, reason: `job_${job.status}` });
      continue;
    }
    results.push(await processEventRefundJob({ jobId: job._id, tenantId }, deps));
  }
  return { processed: results.length, results, accepted: jobs.length };
}
