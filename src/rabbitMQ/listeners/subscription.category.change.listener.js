import logger from "../../config/logger.js";
import { getMembershipPricing, defaultMemberInvoiceDeps } from "../../handlers/application.approval.listener.js";
import {
  acceptMemberInvoiceJob,
  runMemberInvoiceJobAttempt,
  MEMBER_INVOICE_PRICE_MISSING,
} from "../../services/memberInvoiceJob.service.js";
import { postCategoryChangeJournals } from "../../controllers/journal.controller.js";
import { globalDBLimiter } from "../../config/globalLimiter.js";
import { resolveLedgerEventTenant } from "../../helpers/eventTenant.js";

function toYmd(value) {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().split("T")[0];
}

/**
 * membership.events → members.subscription.category.changed.v1
 * Uses pricing for old/new category at respective start dates, then posts the same
 * prorated journals as POST /api/journal/change-category (changeDate = new subscription start).
 */
export async function handleSubscriptionCategoryChanged(payload, deps = defaultMemberInvoiceDeps) {
  const data = payload.data || payload;
  // Envelope tenant canonical, data.tenantId fallback; a mismatch throws (quarantined via
  // retry -> DLQ) instead of posting journals under a guessed tenant.
  const tenantId = resolveLedgerEventTenant(payload, {
    logger,
    eventType: "members.subscription.category.changed.v1",
  });
  if (!tenantId) {
    logger.error(
      { eventId: payload?.eventId },
      "category.changed: no tenant on envelope or data - journals not posted",
    );
    return;
  }
  const {
    subscriptionId,
    profileId,
    applicationId,
    memberId,
    adjustmentKey,
    previousMembershipCategory,
    membershipCategory,
    previousStartDate,
    subscriptionStartDate,
  } = data;

  if (!subscriptionId) {
    logger.warn("category.changed: missing subscriptionId");
    return;
  }
  if (!adjustmentKey) {
    logger.warn({ subscriptionId }, "category.changed: missing adjustmentKey");
    return;
  }
  if (
    memberId == null ||
    (typeof memberId === "string" && memberId.trim() === "")
  ) {
    logger.warn(
      { subscriptionId },
      "category.changed: no memberId — skip GL (assign membership number and re-trigger if needed)"
    );
    return;
  }

  // D8 (P1, owner 2027-01-02): no "General All Grades" substitute for a category missing from the event (an
  // unverified default); such a change is stored and frozen for finance review below, nothing posted.
  const prevCat =
    previousMembershipCategory != null && String(previousMembershipCategory).trim()
      ? String(previousMembershipCategory).trim()
      : null;
  const newCat =
    membershipCategory != null && String(membershipCategory).trim()
      ? String(membershipCategory).trim()
      : null;

  const prevStart = toYmd(previousStartDate);
  const newStart = toYmd(subscriptionStartDate);
  if (!prevStart || !newStart) {
    logger.warn(
      { subscriptionId, previousStartDate, subscriptionStartDate },
      "category.changed: invalid start dates"
    );
    return;
  }

  const docNoBase = `CAT-${subscriptionId}-${adjustmentKey}`;

  // D8: the change is a durable job (the membership billing job store, kind "category_change"), stored before
  // anything is priced or posted; the message is acknowledged only once it is stored. One attempt runs now; a
  // missing catalogue price waits (rechecked, finance alerted, no attempt used), other failures retry on the stored
  // schedule or freeze for finance review, exactly like the membership invoice (#83/#84).
  const job = await acceptMemberInvoiceJob(
    {
      tenantId,
      invoiceKey: `CATCHG-${subscriptionId}-${adjustmentKey}`,
      doc: {
        kind: "category_change",
        applicationId: applicationId ?? null,
        subscriptionId: String(subscriptionId),
        memberId: String(memberId),
        profileId: profileId ?? null,
        messageEventId: payload?.eventId ?? null,
        categoryName: newCat,
        dateJoined: newStart,
        postingDate: new Date(deps.now()).toISOString().split("T")[0],
        docNo: `${docNoBase}-CATNET`,
        categoryChange: { previousCategory: prevCat, newCategory: newCat, previousStartDate: prevStart, newStartDate: newStart, adjustmentKey: String(adjustmentKey), docNoBase },
      },
    },
    deps,
  );
  try {
    if (job.status === "pending" || job.status === "processing") {
      await runMemberInvoiceJobAttempt({ jobId: job._id, tenantId }, deps);
    } else if (job.status === "review") {
      (deps.logger || logger).error(
        { alert: "MEMBER_INVOICE_REVIEW_PENDING", kind: "category_change", tenantId, jobId: String(job._id), invoiceKey: job.invoiceKey, frozenCode: job.frozenCode },
        "category change adjustment frozen for finance review - this message adds no work",
      );
    }
  } catch (error) {
    logger.error({ error: error.message, subscriptionId, memberId }, "category.changed: attempt failed - the recovery sweep retries it");
  }
}

/**
 * The work of a category_change job (run by the membership billing job runner). D8 (P1, owner 2027-01-02): a category
 * adjustment is posted only from VERIFIED fees: each side is a catalogue price of exactly that category (D7's exact
 * product match) or a no-fee category. A default fee (EUR 500.00 for most categories) is never used: the job waits
 * for pricing. A category missing from the event is a definitive refusal (frozen for review: waiting cannot fix it).
 * Posting is idempotent: one journal under the deterministic docNo CAT-<subscriptionId>-<adjustmentKey>-CATNET (unique
 * per tenant), so a retry or redelivery after a posted attempt posts nothing more.
 */
export async function postCategoryChangeForJob(job) {
  const c = job.categoryChange || {};
  const { tenantId, memberId, profileId, applicationId } = job;
  if (!c.previousCategory || !c.newCategory) {
    throw Object.assign(
      new Error(`category change without ${!c.previousCategory ? "the previous" : "the new"} membership category - not priced with a default category, nothing posted`),
      { status: 422 },
    );
  }
  const price = (categoryName, startDate) =>
    globalDBLimiter(() =>
      getMembershipPricing({ categoryName, subscriptionDetails: {}, startDate, tenantId, profileId, applicationId, referenceIsoDate: job.postingDate, requireExactProduct: true }),
    );
  const oldP = await price(c.previousCategory, c.previousStartDate);
  const newP = await price(c.newCategory, c.newStartDate);
  const verified = (p) => p.priceSource === "catalogue" || p.priceSource === "no_fee_category";
  for (const [side, p, cat] of [["previous", oldP, c.previousCategory], ["new", newP, c.newCategory]]) {
    if (!verified(p)) {
      throw Object.assign(
        new Error(`no catalogue price for the ${side} membership category "${cat}" (product match: ${p.productMatch ?? "n/a"}) - category adjustment not posted`),
        { code: MEMBER_INVOICE_PRICE_MISSING, awaitingPricing: true, productMatch: p.productMatch },
      );
    }
  }
  if (oldP.annualFee === 0 && newP.annualFee === 0) {
    return { result: "no_amount", docNo: null }; // no-fee to no-fee: nothing to adjust
  }
  await postCategoryChangeJournals({
    date: job.postingDate,
    docNoBase: c.docNoBase,
    memberId,
    oldIncomeCode: oldP.incomeCode,
    oldCategoryName: c.previousCategory,
    oldAnnualFee: oldP.annualFee,
    newIncomeCode: newP.incomeCode,
    newCategoryName: c.newCategory,
    newAnnualFee: newP.annualFee,
    changeDate: c.newStartDate,
    previousSubscriptionStartDate: c.previousStartDate,
    periodBucket: "current",
    tenantId,
  });
  logger.info({ subscriptionId: job.subscriptionId, docNoBase: c.docNoBase, memberId, prevCat: c.previousCategory, newCat: c.newCategory }, "category.changed: GL journals posted");
  return { result: "posted", docNo: `${c.docNoBase}-CATNET` };
}
