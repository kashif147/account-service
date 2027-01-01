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
const defaultDeps = { Payment, Refund, getStripe, postBalancedJournal, logger, ensureRefundKeyIndex: ensureEventCancellationRefundIndex };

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
 * is a Refund from before the key without a ledger outcome.
 */
async function completeExistingRefund({ tenantId, registrationId, existing, deps }) {
  const refundId = String(existing._id);
  if (existing.glStatus === "posted") return { registrationId, refundId, skipped: true, reason: "already_refunded" };
  if (existing.glStatus === "gl_failed") return { registrationId, refundId, skipped: true, reason: "already_refunded_gl_failed" };
  // A Refund recorded before the key existed (created by an earlier image) without a ledger outcome is historical:
  // finance may have handled it by hand, so it is reported, never posted automatically (no automatic correction of
  // historical records). Only a Refund this code created (it carries the key) is completed.
  if (!existing.eventCancellationKey) {
    deps.logger.error(
      { alert: "EVENT_REFUND_LEDGER_UNCONFIRMED", tenantId, registrationId, refundId },
      "Event cancellation refund: earlier Refund without a ledger outcome - not posted automatically, finance to review",
    );
    return { registrationId, refundId, skipped: true, reason: "already_refunded_gl_unconfirmed" };
  }
  const payment = await deps.Payment.findOne({ _id: existing.paymentId, tenantId });
  if (!payment) {
    deps.logger.error({ tenantId, registrationId, refundId }, "Event cancellation refund: Refund without its Payment - ledger entry not completed");
    return { registrationId, refundId, skipped: true, reason: "payment_not_found" };
  }
  await applyPaymentRefundStatus({ tenantId, payment, deps });
  const { glPosted, glDocNo } = await postEventCancellationRefundJournal({ refundDoc: existing, payment, tenantId, deps });
  deps.logger.warn({ tenantId, registrationId, refundId, glPosted }, "Event cancellation refund: existing Refund completed (no second refund)");
  return { registrationId, refundId, completedExisting: true, glPosted, glDocNo };
}

/** Creates the Refund with the payment's key; a concurrent copy that created it first is adopted instead. */
async function createOrAdoptRefund({ tenantId, paymentId, doc, deps }) {
  try {
    return { created: await deps.Refund.create({ ...doc, eventCancellationKey: eventCancellationKey(paymentId) }) };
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
  try {
    const journal = await deps.postBalancedJournal({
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
    if (journal?.docNo) {
      await deps.Refund.updateOne({ _id: refundDoc._id, tenantId }, { $set: { glDocNo: journal.docNo, glStatus: "posted" } });
      return { glPosted: true, glDocNo: journal.docNo };
    }
    await deps.Refund.updateOne({ _id: refundDoc._id, tenantId }, { $set: { glStatus: "gl_failed" } });
    return { glPosted: false, glDocNo: null };
  } catch (err) {
    deps.logger.error({ err, docNo, refundId: String(refundDoc._id) }, "postEventCancellationRefundJournal failed");
    await deps.Refund.updateOne({ _id: refundDoc._id, tenantId }, { $set: { glStatus: "gl_failed" } }).catch(() => {});
    return { glPosted: false, glDocNo: null };
  }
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

  const { glPosted, glDocNo } = await postEventCancellationRefundJournal({ refundDoc, payment, tenantId, deps });

  return { registrationId, refundId: refundDoc._id.toString(), glPosted, glDocNo };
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

  // fail closed: without the confirmed unique key two copies could each refund; nothing is refunded and the
  // message is retried by the consumer (thrown)
  let guardReady = false;
  try {
    guardReady = await deps.ensureRefundKeyIndex();
  } catch (err) {
    deps.logger.error({ err: err?.message }, "event cancellation refund key index check failed");
  }
  if (!guardReady) {
    deps.logger.error({ alert: "EVENT_REFUND_GUARD_UNCONFIRMED", tenantId, eventId }, "events.event.cancelled.v1: refund duplicate guard not confirmed - nothing refunded; message retried by the consumer, then dead-lettered");
    throw new Error("EVENT_REFUND_GUARD_UNCONFIRMED");
  }

  const results = [];
  for (const candidate of refundCandidates) {
    try {
      results.push(await refundOneCandidate({ tenantId, eventId, candidate, deps }));
    } catch (err) {
      deps.logger.error(
        { err, tenantId, eventId, registrationId: candidate?.registrationId },
        "Failed to process event cancellation refund candidate",
      );
      results.push({ registrationId: candidate?.registrationId, error: "refund_failed" });
    }
  }

  return { processed: results.length, results };
}
