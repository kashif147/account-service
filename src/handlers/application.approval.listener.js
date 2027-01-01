// Example listener for application approval events
// This creates invoices automatically when applications are approved

import logger from "../config/logger.js";
import {
  invoice,
  claimApplicationCredit,
  relinkRefundGlFromApplicationToMember,
  relinkPostedRefundGlFromRefundDocuments,
} from "../controllers/journal.controller.js";
import CoA from "../models/coa.model.js";
import Product from "../models/product.model.js";
import Pricing from "../models/pricing.model.js";
import GLTransaction from "../models/glTransaction.model.js";
import Payment from "../models/payment.model.js";
import Refund from "../models/refund.model.js";
import { globalDBLimiter } from "../config/globalLimiter.js";
import { isNoFeeMembershipCategory } from "../helpers/noFeeMembershipCategory.js";
import { resolveLedgerEventTenant } from "../helpers/eventTenant.js";
import {
  acceptMemberInvoiceJob,
  MEMBER_INVOICE_PRICE_MISSING,
  memberInvoiceJobDefaults,
  runDueMemberInvoiceJobs,
  runMemberInvoiceJobAttempt,
} from "../services/memberInvoiceJob.service.js";

/**
 * Maps membership category to income account code
 * Update this mapping based on your Chart of Accounts
 */
function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(
      Date.UTC(
        value.getUTCFullYear(),
        value.getUTCMonth(),
        value.getUTCDate(),
        12,
        0,
        0,
        0
      )
    );
  }
  const raw = String(value).trim();
  if (!raw) return null;
  const dmyMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (dmyMatch) {
    const [, day, month, year] = dmyMatch;
    return new Date(
      Date.UTC(Number(year), Number(month) - 1, Number(day), 12, 0, 0, 0)
    );
  }
  const datePart = raw.split("T")[0];
  if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    const [year, month, day] = datePart.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day, 12, 0, 0, 0));
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      12,
      0,
      0,
      0
    )
  );
}

/** Normalize to YYYY-MM-DD or null. */
function toIsoDateOnly(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? null
      : value.toISOString().split("T")[0];
  }
  const s = String(value).split("T")[0];
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/** Calendar days from anchor (UTC date-only) to reference (inclusive span); null if invalid. */
function utcCalendarDaysFromAnchorToReference(anchorDate, referenceDate) {
  if (
    !anchorDate ||
    !referenceDate ||
    Number.isNaN(anchorDate.getTime()) ||
    Number.isNaN(referenceDate.getTime())
  ) {
    return null;
  }
  const msPerDay = 86400000;
  return Math.floor(
    (referenceDate.getTime() - anchorDate.getTime()) / msPerDay
  );
}

function utcTodayDateOnly() {
  const n = new Date();
  return new Date(
    Date.UTC(
      n.getUTCFullYear(),
      n.getUTCMonth(),
      n.getUTCDate(),
      12,
      0,
      0,
      0
    )
  );
}

/**
 * Retrospective pricing when either:
 * - Any anchor (membership start / dateJoined, submissionDate, applicationDate) is strictly more than
 *   RETROSPECTIVE_PRICING_LAG_DAYS before today UTC (when this handler runs), or
 * - Any anchor falls in a calendar year before the reference year (e.g. joined late December, approved January —
 *   allows inactive catalogue rows for the membership-start year such as 2025 fees).
 * When true, fee lookup omits pricing isActive so inactive bands matching the subscription start may apply.
 */
const RETROSPECTIVE_PRICING_LAG_DAYS = 90;

function collectRetrospectiveAnchorDates(subscriptionDetails, membershipStartIso) {
  const anchors = [];
  const push = (value) => {
    const p = parseDate(value);
    if (p && !Number.isNaN(p.getTime())) anchors.push(p);
  };
  push(membershipStartIso);
  if (subscriptionDetails && typeof subscriptionDetails === "object") {
    push(subscriptionDetails.dateJoined);
    push(subscriptionDetails.submissionDate);
    push(subscriptionDetails.applicationDate);
  }
  const seen = new Set();
  const unique = [];
  for (const d of anchors) {
    const key = d.toISOString().split("T")[0];
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(d);
    }
  }
  return unique;
}

function isRetrospectivePricingCase({
  subscriptionDetails,
  membershipStartIso,
  referenceIsoDate,
}) {
  const refParsed = parseDate(referenceIsoDate) || utcTodayDateOnly();
  if (!refParsed || Number.isNaN(refParsed.getTime())) return false;
  const anchors = collectRetrospectiveAnchorDates(
    subscriptionDetails,
    membershipStartIso
  );
  const refYear = refParsed.getUTCFullYear();
  for (const anchor of anchors) {
    if (anchor.getUTCFullYear() < refYear) return true;
  }
  for (const anchor of anchors) {
    const days = utcCalendarDaysFromAnchorToReference(anchor, refParsed);
    if (days != null && days > RETROSPECTIVE_PRICING_LAG_DAYS) return true;
  }
  return false;
}

/**
 * Backfill refunds created against application credit so they follow the processed member.
 * This mirrors CLAIM transfer semantics for downstream reporting.
 */
async function associateRefundsWithMember({
  tenantId,
  applicationId,
  memberId,
}) {
  if (!tenantId || !applicationId || !memberId) return;

  // 1) Refund docs directly keyed by applicationId.
  const directResult = await globalDBLimiter(async () => {
    return Refund.updateMany(
      {
        tenantId,
        applicationId,
        $or: [{ memberId: { $exists: false } }, { memberId: null }, { memberId: "" }],
      },
      { $set: { memberId } }
    );
  });

  // 2) Refund docs linked to payments that were keyed by applicationId.
  const paymentIds = await globalDBLimiter(async () => {
    const payments = await Payment.find({ tenantId, applicationId })
      .select("_id")
      .lean();
    return payments.map((p) => p._id);
  });

  let linkedResult = { modifiedCount: 0 };
  if (paymentIds.length) {
    linkedResult = await globalDBLimiter(async () => {
      return Refund.updateMany(
        {
          tenantId,
          paymentId: { $in: paymentIds },
          $or: [{ memberId: { $exists: false } }, { memberId: null }, { memberId: "" }],
        },
        { $set: { memberId } }
      );
    });
  }

  const updatedCount =
    (directResult?.modifiedCount || 0) + (linkedResult?.modifiedCount || 0);

  if (updatedCount > 0) {
    logger.info(
      { tenantId, applicationId, memberId, updatedRefunds: updatedCount },
      "Associated historical refunds to processed member"
    );
  }
}

/** Collapse spaces and slash spacing so "Short-term / Relief" matches "Short-term/Relief (…)". */
function normalizeCategoryLabel(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\s*\/\s*/g, "/")
    .trim();
}

/**
 * Resolve CoA income code from CRM/subscription category string.
 * Exact match first; then prefix match on normalized labels (longer keys first).
 */
function resolveIncomeCodeKey(categoryName, categoryToIncomeCode) {
  if (categoryName != null && categoryToIncomeCode[categoryName]) {
    return categoryToIncomeCode[categoryName];
  }
  const fullNorm = normalizeCategoryLabel(categoryName);
  const pairs = Object.entries(categoryToIncomeCode).sort(
    (a, b) => normalizeCategoryLabel(b[0]).length - normalizeCategoryLabel(a[0]).length,
  );
  for (const [label, code] of pairs) {
    const kn = normalizeCategoryLabel(label);
    if (!kn) continue;
    if (fullNorm === kn) return code;
    if (fullNorm.startsWith(kn)) {
      const next = fullNorm[kn.length];
      if (next === undefined || next === " " || next === "(") return code;
    }
  }
  return null;
}

async function getIncomeCodeForCategory(categoryName, tenantId) {
  // Default mapping - customize based on your CoA (keys are canonical; variants match via normalize + prefix)
  const categoryToIncomeCode = {
    "General All Grades": "4000",
    "Short-term / Relief": "4010",
    "Private nursing home": "4040",
    "Affiliate members": "4050",
    Lecturing: "4060",
    Associate: "4070",
    "Retired Associate": "4080",
    Students: "4090",
    // Add more mappings as needed
  };

  const code = resolveIncomeCodeKey(categoryName, categoryToIncomeCode);
  if (code) {
    const coa = tenantId ? await CoA.findOne({ tenantId, code }).lean() : null;
    if (coa) return code;
  }

  logger.warn(
    { categoryName, resolvedCode: code },
    "Using default income code 4000 for category (no map match or CoA row missing)"
  );
  return "4000";
}

/**
 * Gets annual fee for membership category
 * Matches products by code OR name against membershipCategory
 * Looks up pricing by effective dates. If retrospective (prior calendar year on any anchor, or >90 day lag),
 * inactive catalogue rows may match (isActive filter omitted); otherwise only active rows match.
 */
export async function getMembershipPricing({
  categoryName,
  subscriptionDetails,
  startDate,
  tenantId,
  profileId,
  applicationId,
  referenceIsoDate,
  // D7 (owner 2027-01-02): the membership invoice needs the price of THIS category. With this option the
  // product must match the category exactly (its code, case-insensitive, or its name after normalising spaces
  // and case) and be the only product that does; a partial match ("Associate" in "Retired Associate") or two
  // exact matches are not a price (productMatch says why). Other callers leave it off: their matching is unchanged.
  requireExactProduct = false,
}) {
  let annualFee = null; // Always start with null - ignore subscriptionDetails.annualFee
  let incomeCode = null;
  let product = null;
  let productMatch = null;

  if (isNoFeeMembershipCategory(categoryName)) {
    logger.info(
      { categoryName, profileId, applicationId },
      "No-fee membership category resolved; annual fee set to zero"
    );
    return { incomeCode: "4090", annualFee: 0, priceSource: "no_fee_category" };
  }

  if (!tenantId) {
    logger.warn(
      { categoryName, profileId, applicationId },
      "Missing tenantId for product lookup"
    );
  } else {
    // Try to match product by code first (exact match, case-insensitive)
    // Then try by name (case-insensitive, supports partial matching)
    const categoryUpper = categoryName?.toUpperCase().trim();
    const categoryEscaped = escapeRegex(categoryName?.trim() || "");

    // More flexible matching: exact match or contains
    const categoryRegex = new RegExp(
      `^${categoryEscaped}$|${categoryEscaped}`,
      "i"
    );

    const productFilter = {
      tenantId,
      isDeleted: false,
      isActive: true,
      $or: [
        { code: categoryUpper },
        { name: categoryRegex },
        // Also try case-insensitive code match
        { code: { $regex: new RegExp(`^${categoryEscaped}$`, "i") } },
      ],
    };
    if (!requireExactProduct) {
      product = await Product.findOne(productFilter).lean();
    } else {
      const wanted = normalizeCategoryLabel(categoryName);
      const candidates = wanted ? await Product.find(productFilter).limit(50).lean() : [];
      const exact = candidates.filter(
        (p) =>
          (p.code != null && String(p.code).trim().toUpperCase() === categoryUpper) ||
          (p.name != null && normalizeCategoryLabel(p.name) === wanted),
      );
      if (exact.length === 1) {
        product = exact[0];
        productMatch = "exact";
      } else {
        productMatch = exact.length > 1 ? "ambiguous" : candidates.length ? "not_exact" : "none";
        logger.warn(
          { categoryName, tenantId, productMatch, candidates: candidates.map((p) => ({ productId: p._id, code: p.code, name: p.name })), profileId, applicationId },
          "No single product matches the membership category exactly - no catalogue price",
        );
      }
    }

    if (product) {
      logger.info(
        {
          categoryName,
          productId: product._id,
          productCode: product.code,
          productName: product.name,
          profileId,
          applicationId,
        },
        "Found matching product for membership category"
      );

      // Get income code from product if available
      // Note: product.code might be a product code, not income account code
      // We'll still use getIncomeCodeForCategory for income code mapping

      // Always look up pricing (ignore any annualFee from subscriptionDetails)
      if (product._id) {
        const subscriptionStartDate = parseDate(startDate);
        if (!subscriptionStartDate) {
          logger.warn(
            {
              productId: product._id,
              startDate,
              categoryName,
              profileId,
              applicationId,
            },
            "Invalid subscription startDate for pricing lookup"
          );
        } else {
          // Find pricing where:
          // - effectiveFrom <= subscriptionStartDate (pricing has started)
          // - effectiveTo >= subscriptionStartDate OR effectiveTo is null (pricing hasn't ended or has no end date)
          // Sort by effectiveFrom descending to get the most recent applicable pricing
          const pricingDateStartUtc = new Date(subscriptionStartDate);
          pricingDateStartUtc.setUTCHours(0, 0, 0, 0);
          const pricingDateEndUtc = new Date(subscriptionStartDate);
          pricingDateEndUtc.setUTCHours(23, 59, 59, 999);

          const membershipStartIso = subscriptionStartDate
            .toISOString()
            .split("T")[0];
          const retrospective = isRetrospectivePricingCase({
            subscriptionDetails,
            membershipStartIso,
            referenceIsoDate:
              referenceIsoDate ||
              new Date().toISOString().split("T")[0],
          });

          const pricingQuery = {
            tenantId,
            productId: product._id,
            isDeleted: false,
            effectiveFrom: { $lte: pricingDateEndUtc },
            $or: [
              { effectiveTo: { $gte: pricingDateStartUtc } },
              { effectiveTo: null },
            ],
          };
          if (!retrospective) {
            pricingQuery.isActive = true;
          }

          const pricing = await Pricing.findOne(pricingQuery)
            .sort({ effectiveFrom: -1 })
            .lean();

          if (pricing) {
            // Prices are stored in cents, so use as-is
            // Priority: price > memberPrice > nonMemberPrice
            annualFee =
              pricing.price ??
              pricing.memberPrice ??
              pricing.nonMemberPrice ??
              null;

            if (annualFee != null) {
              logger.info(
                {
                  productId: product._id,
                  pricingId: pricing._id,
                  annualFee,
                  annualFeeInEuros: (annualFee / 100).toFixed(2), // For logging clarity
                  subscriptionStartDate: subscriptionStartDate.toISOString(),
                  retrospectiveMembershipPricing: retrospective,
                  pricingIsActive: pricing.isActive,
                  pricingEffectiveFrom: pricing.effectiveFrom
                    ? new Date(pricing.effectiveFrom).toISOString()
                    : null,
                  pricingEffectiveTo: pricing.effectiveTo
                    ? new Date(pricing.effectiveTo).toISOString()
                    : null,
                  profileId,
                  applicationId,
                },
                retrospective
                  ? "Found pricing for delayed approval window (isActive not required)"
                  : "Found pricing for product matching subscription start date"
              );
            } else {
              logger.warn(
                {
                  productId: product._id,
                  pricingId: pricing._id,
                  profileId,
                  applicationId,
                },
                "Pricing found but no price value (price, memberPrice, or nonMemberPrice) is set"
              );
            }
          } else {
            // Log all available pricings for debugging
            const listQuery = {
              tenantId,
              productId: product._id,
              isDeleted: false,
            };
            if (!retrospective) {
              listQuery.isActive = true;
            }
            const allPricings = await Pricing.find(listQuery)
              .sort({ effectiveFrom: -1 })
              .lean();

            logger.warn(
              {
                productId: product._id,
                subscriptionStartDate: subscriptionStartDate.toISOString(),
                retrospectiveMembershipPricing: retrospective,
                categoryName,
                availablePricings: allPricings.map((p) => ({
                  pricingId: p._id,
                  effectiveFrom: p.effectiveFrom
                    ? new Date(p.effectiveFrom).toISOString()
                    : null,
                  effectiveTo: p.effectiveTo
                    ? new Date(p.effectiveTo).toISOString()
                    : null,
                  price: p.price ?? p.memberPrice ?? p.nonMemberPrice,
                  priceInEuros: p.price
                    ? (p.price / 100).toFixed(2)
                    : p.memberPrice
                    ? (p.memberPrice / 100).toFixed(2)
                    : p.nonMemberPrice
                    ? (p.nonMemberPrice / 100).toFixed(2)
                    : null,
                })),
                profileId,
                applicationId,
              },
              retrospective
                ? "No pricing found for product in delayed-approval / retrospective window"
                : "No active pricing found for product matching subscription start date range"
            );
          }
        }
      }
    } else {
      logger.warn(
        {
          categoryName,
          categoryUpper,
          tenantId,
          profileId,
          applicationId,
        },
        "No product found matching code or name for membership category"
      );
    }
  }

  // Get income code from category mapping (not from product.code)
  if (incomeCode == null) {
    incomeCode = await getIncomeCodeForCategory(categoryName, tenantId);
  }

  // Where the fee came from, for callers that must not charge a default (payment links accept
  // only "catalogue"). Additive: existing callers ignore it and keep the fallback below.
  const priceSource = annualFee == null ? "fallback" : "catalogue";

  // Fallback to defaults only if no pricing found
  if (annualFee == null) {
    // fallback defaults if no pricing found (in cents to match pricing table format)
    const defaultFees = {
      "General All Grades": 50000, // 500.00 in cents
      Associate: 30000, // 300.00 in cents
      Student: 0,
      "Undergraduate Student": 0,
      undergraduate_student: 0,
    };
    annualFee = defaultFees[categoryName] || 50000; // Default to 500.00 in cents
    logger.warn(
      {
        categoryName,
        annualFee,
        annualFeeInEuros: (annualFee / 100).toFixed(2),
        profileId,
        applicationId,
      },
      "Using default annual fee - no product or pricing found"
    );
  }

  // Return annualFee in cents (as stored in pricing table)
  // Note: Caller should convert to base currency (divide by 100) when passing to invoice function
  return { incomeCode, annualFee, priceSource, ...(requireExactProduct ? { productMatch } : {}) };
}

/**
 * Handles application processed event
 * Creates invoice for the newly processed member
 */
export async function handleApplicationApproved(payload) {
  try {
    const {
      applicationId,
      profileId,
      memberId: payloadMemberId,
      effective,
      subscriptionAttributes,
      tenantId,
    } = payload.data || payload; // Handle both wrapped and unwrapped payloads

    if (!applicationId || !profileId) {
      logger.warn(
        { applicationId, profileId },
        "Missing required fields for invoice creation"
      );
      return;
    }

    // Extract subscription details
    const subDetails = effective?.subscriptionDetails || {};
    const categoryName =
      subDetails.membershipCategory ||
      effective?.professionalDetails?.membershipCategory ||
      "General All Grades";

    // Use subscription startDate (from subscription service) if available,
    // otherwise fall back to dateJoined from subscriptionDetails
    // This is the date that should be used for pricing lookup
    // Normalize to ISO date string (YYYY-MM-DD) for consistency
    let subscriptionStartDate =
      subscriptionAttributes?.startDate || subDetails.dateJoined || new Date();

    // Ensure it's a Date object first, then convert to ISO string
    if (subscriptionStartDate instanceof Date) {
      subscriptionStartDate = subscriptionStartDate.toISOString().split("T")[0];
    } else if (typeof subscriptionStartDate === "string") {
      // If it's already a string, ensure it's in YYYY-MM-DD format
      subscriptionStartDate = subscriptionStartDate.split("T")[0];
    } else {
      subscriptionStartDate = new Date().toISOString().split("T")[0];
    }

    const dateJoined = subscriptionStartDate;

    // Get memberId from subscription service or use profileId temporarily
    // Note: memberId should be available after member is created
    const memberId =
      payloadMemberId ||
      subscriptionAttributes?.memberId ||
      `profile:${profileId}`;

    // IMPORTANT: Invoice creation and credit claiming should happen AFTER member is created
    // If memberId is not yet available (temporary profile: prefix), skip invoice creation here
    // The handleMemberCreated function will handle both invoice creation and credit claiming
    if (memberId && !memberId.startsWith("profile:")) {
      logger.info(
        {
          applicationId,
          memberId,
        },
        "MemberId is available - will create invoice and claim credit in member created event"
      );
      // Store the data for later use in handleMemberCreated
      // The invoice will be created when the member is actually created
    } else {
      logger.info(
        {
          applicationId,
          memberId,
        },
        "MemberId not yet available - invoice creation will be handled by member created event"
      );
    }
  } catch (error) {
    logger.error(
      { error: error.message, applicationId: payload?.data?.applicationId },
      "Error handling application processed event"
    );
    // Don't throw - allow event processing to continue
    // The invoice can be created manually if needed
  }
}

/**
 * Handles member created event
 * Creates invoice and claims application credit after member is created
 * Requires membership number (memberId) on the event: invoices are never posted against applicationId alone.
 */
/** A membership invoice's inputs from the event (only what pricing and posting read), fixed at intake. */
function membershipInvoiceInput({ applicationId, subscriptionId, effective, subscriptionAttributes, now = new Date() }) {
  const subDetails = effective?.subscriptionDetails || {};
  const categoryName =
    subDetails.membershipCategory ||
    effective?.professionalDetails?.membershipCategory ||
    "General All Grades";

  // Use subscription startDate (from subscription service) if available,
  // otherwise fall back to dateJoined from subscriptionDetails
  let subscriptionStartDate =
    subscriptionAttributes?.startDate || subDetails.dateJoined || new Date();

  // Ensure it's a Date object first, then convert to ISO string
  if (subscriptionStartDate instanceof Date) {
    subscriptionStartDate = subscriptionStartDate.toISOString().split("T")[0];
  } else if (typeof subscriptionStartDate === "string") {
    subscriptionStartDate = subscriptionStartDate.split("T")[0];
  } else {
    subscriptionStartDate = now.toISOString().split("T")[0];
  }

  // GL invoice posting date = when the invoice is first taken on (UTC calendar date), fixed in the job: the docNo
  // (INV-<year>-<key>) and the pricing reference date follow it, so a retry after a year end posts the same docNo.
  // Membership fee and pro-rata always use dateJoined via joinDate on the invoice API.
  const postingDate = now.toISOString().split("T")[0];
  const year = parseInt(postingDate.slice(0, 4), 10);
  const invoiceKey = String(applicationId ? applicationId : `SUB-${subscriptionId}`);
  const asText = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
  return {
    invoiceKey,
    categoryName,
    dateJoined: subscriptionStartDate,
    subscriptionDetails: {
      dateJoined: asText(subDetails.dateJoined),
      submissionDate: asText(subDetails.submissionDate),
      applicationDate: asText(subDetails.applicationDate),
    },
    postingDate,
    docNo: `INV-${year}-${invoiceKey}`,
  };
}

const isDuplicateInvoiceError = (err) =>
  err?.message?.includes("duplicate") || err?.message?.includes("E11000") || err?.code === 11000;

/**
 * One attempt's work (deps.work of a member invoice job): price the membership and post its invoice, unless no fee
 * is due or the invoice already exists (any posting year). Throws when the invoice was not posted (the job retries
 * it, or freezes it on a definitive refusal); never posts a second invoice: the existing-invoice check, the job's
 * fixed docNo and the unique {tenantId, docNo} index.
 */
export async function postMembershipInvoiceForJob(job) {
  const { tenantId, applicationId, memberId, profileId, docNo } = job;
  // Get income code and annual fee (from pricing if available)
  // Wrap in global limiter to prevent connection pool exhaustion
  const { incomeCode, annualFee, priceSource, productMatch } = await globalDBLimiter(async () => {
    return await getMembershipPricing({
      categoryName: job.categoryName,
      subscriptionDetails: job.subscriptionDetails || {},
      startDate: job.dateJoined,
      tenantId,
      profileId,
      applicationId,
      referenceIsoDate: job.postingDate,
      requireExactProduct: true,
    });
  });


  // No fee only for a no-fee category or a catalogue price of 0: a 0 from the hard-coded fallback is a MISSING
  // price (D7, owner 2027-01-02: legitimate zero-priced catalogue entries are distinguished from missing prices).
  if (annualFee === 0 && (priceSource === "no_fee_category" || priceSource === "catalogue")) {
    logger.info(
      { applicationId, memberId, categoryName: job.categoryName, annualFee, incomeCode, docNo },
      "Skipping invoice creation for no-fee membership category"
    );
    return { result: "no_fee", docNo: null, annualFee: 0 };
  }

  // Idempotency check: one membership invoice per tenant + application (or subscription),
  // whatever year it was posted in (an invoice posted before the job existed carries another
  // year's docNo). Anchored match on the indexed { tenantId, docNo } (excludes the "-PRORATA"
  // adjustment). Concurrent duplicates are stopped by the job's claim and the unique
  // { tenantId, docNo } index (E11000, handled below).
  const existingInvoice = await globalDBLimiter(async () => {
    return await GLTransaction.findOne({
      tenantId,
      docNo: { $regex: `^INV-\\d{4}-${escapeRegex(job.invoiceKey)}$` },
    }).lean();
  });
  if (existingInvoice) {
    logger.info(
      { applicationId, memberId, docNo, existingInvoiceId: existingInvoice._id },
      "Invoice already exists - skipping creation (idempotency check)"
    );
    return { result: "already_invoiced", docNo: existingInvoice.docNo, annualFee: priceSource === "catalogue" ? annualFee : null };
  }

  // D7 (P1, owner 2027-01-02): nothing is posted below except at a catalogue price. A no-fee
  // category and an invoice that already exists are settled above (neither posts anything).
  // getMembershipPricing falls back to a hard-coded default fee (EUR 500.00 for most categories) when no product or
  // price row matches; that amount is never invoiced. The job waits for pricing instead (the runner rechecks it
  // without using up an attempt, see services/memberInvoiceJob.service.js) and finance is alerted.
  if (priceSource !== "catalogue" && priceSource !== "no_fee_category") {
    throw Object.assign(
      new Error(`no catalogue price for membership category "${job.categoryName ?? ""}" on ${job.dateJoined ?? "the start date"} (product match: ${productMatch ?? "n/a"}) - invoice not posted`),
      { code: MEMBER_INVOICE_PRICE_MISSING, awaitingPricing: true, productMatch },
    );
  }

  logger.info(
    {
      applicationId,
      memberId,
      categoryName: job.categoryName,
      annualFee,
      incomeCode,
      docNo,
      dateJoined: job.dateJoined,
      invoicePostingDate: job.postingDate,
    },
    "Creating invoice for newly created member"
  );

  // annualFee is already in cents (minor units) - use directly
  const invoiceReq = {
    tenantId,
    ctx: { tenantId },
    body: {
      date: job.postingDate,
      docNo,
      memberId,
      annualFee, // Integer in cents
      incomeCode,
      categoryName: job.categoryName,
      periodBucket: "current",
      joinDate: job.dateJoined,
    },
  };
  let posted = false;
  let failure = null;
  const invoiceRes = {
    created: (data) => {
      posted = true;
      logger.info(
        { docNo, memberId, invoiceCount: Array.isArray(data) ? data.length : 1 },
        "Invoice created successfully for new member"
      );
    },
    status: () => invoiceRes,
    json: () => {},
  };
  await invoice(invoiceReq, invoiceRes, (err) => {
    if (err) failure = err;
  });
  if (failure) {
    if (isDuplicateInvoiceError(failure)) {
      logger.info(
        { applicationId, memberId, docNo, error: failure.message },
        "Invoice creation failed due to duplicate - likely already exists (idempotency)"
      );
      return { result: "already_invoiced", docNo, annualFee };
    }
    logger.error(
      { error: failure.message, status: failure.status ?? failure.statusCode, applicationId, memberId, docNo },
      "Failed to create invoice for new member - its job retries it (or freezes it for finance review)"
    );
    throw failure;
  }
  if (!posted) throw new Error(`MEMBER_INVOICE_NOT_CONFIRMED: ${docNo}`);
  return { result: "invoiced", docNo, annualFee };
}

/**
 * D6 (P1, owner 2027-01-02): the application credit claim as a durable step of the membership invoice job.
 * Before, the claim ran after the job completed, best effort: a failure was logged and the message acknowledged, so a
 * member who had paid before approval kept the invoice debt with no available credit (shown offline: EUR 326 owed,
 * 0 credit). Its own idempotency key is the claim journal's deterministic docNo CLAIM-<applicationId> (unique per
 * tenant; checked before posting, and postBalancedJournal returns the entry for a known docNo), independent of the
 * invoice's docNo, so a claim retry never posts the invoice again (the invoice step finds its own docNo first).
 * Outcomes: claimed | already_claimed | none (no credit entry: no payment before approval, a definitive success, never
 * retried) | not_applicable (no applicationId). A 4xx refusal freezes the job for finance review; anything else is
 * thrown, so the job retries on its stored schedule (never swallowed).
 */
export async function claimApplicationCreditForJob(job, { claim = claimApplicationCredit } = {}) {
  const { tenantId, applicationId, memberId } = job;
  if (!applicationId || !memberId) return { result: "not_applicable", docNo: null };
  const docNo = `CLAIM-${applicationId}`;
  const existing = await globalDBLimiter(() => GLTransaction.findOne({ tenantId, docNo }).lean());
  if (existing) return { result: "already_claimed", docNo };
  let created = null;
  let failure = null;
  const req = { tenantId, ctx: { tenantId }, body: { date: job.postingDate, docNo, applicationId, memberId, bucket: "current" } };
  const res = { created: (data) => { created = data ?? {}; }, status: () => res, json: () => {} };
  await claim(req, res, (err) => { failure = err || null; });
  if (failure) {
    const msg = String(failure.message || failure);
    if (/No credit entry found/.test(msg)) return { result: "none", docNo: null };
    if (failure.code === 11000 || /E11000|duplicate/i.test(msg)) {
      const now = await globalDBLimiter(() => GLTransaction.findOne({ tenantId, docNo }).lean());
      if (now) return { result: "already_claimed", docNo };
    }
    throw Object.assign(new Error(`application credit claim failed: ${msg}`), { status: failure.status ?? failure.statusCode });
  }
  if (created == null) throw new Error("application credit claim gave no outcome");
  return { result: created.existing ? "already_claimed" : "claimed", docNo };
}

/** The invoice job's work: the invoice, then (once the invoice exists or none is due) the credit claim (D6). */
export async function postMembershipInvoiceAndClaimForJob(job, deps = {}) {
  const invoice = await postMembershipInvoiceForJob(job);
  const creditClaim = await claimApplicationCreditForJob(job, deps);
  return { ...invoice, creditClaim };
}

/** After the job completed (the claim is in the job, D6): keep the application's refunds with the member (best effort). */
async function relinkRefundsAfterClaim({ tenantId, applicationId, memberId }) {
  if (!applicationId || !memberId) return;
  try {
    await associateRefundsWithMember({ tenantId, applicationId, memberId });
    await relinkRefundGlFromApplicationToMember({ applicationId, memberId, tenantId });
    await relinkPostedRefundGlFromRefundDocuments({ tenantId, applicationId, memberId });
  } catch (err) {
    logger.warn({ tenantId, applicationId, memberId, error: err.message }, "Failed to relink refund GL / materialized balances to member");
  }
}

/**
 * Claims the application credit for the member (only once the membership invoice exists or none is due) and keeps
 * the application's refunds with the member. Best effort, as before (a failure is logged, never retried here).
 */
async function claimCreditAndRelink({ tenantId, applicationId, memberId }) {
  const invoicePostingDate = new Date().toISOString().split("T")[0];
  try {
    // Step 2: Claim application credit — requires both IDs (transfers 2020 app credit → member 2020)
    if (!applicationId || !memberId) {
      logger.info(
        { applicationId, memberId },
        "Skipping credit claim until both applicationId and memberId are available"
      );
    } else {
      const claimDocNo = `CLAIM-${applicationId}`;

      const existingClaim = await globalDBLimiter(async () => {
        return await GLTransaction.findOne({
          tenantId,
          docNo: claimDocNo,
        }).lean();
      });

      if (existingClaim) {
        logger.info(
          {
            applicationId,
            memberId,
            claimDocNo,
            existingClaimId: existingClaim._id,
          },
          "Credit already claimed - skipping (idempotency check)"
        );
      } else {
        logger.info(
          { applicationId, memberId },
          "Attempting to claim application credit for new member"
        );

        const claimReq = {
          tenantId,
          ctx: { tenantId },
          body: {
            date: invoicePostingDate,
            docNo: claimDocNo,
            applicationId,
            memberId,
            bucket: "current",
          },
        };

        const claimRes = {
          created: (data) => {
            logger.info(
              {
                applicationId,
                memberId,
                docNo: claimReq.body.docNo,
              },
              "Application credit claimed successfully for new member"
            );
          },
          status: () => claimRes,
          json: () => {},
        };

        const claimNext = (err) => {
          if (err) {
            if (err.message?.includes("No credit entry found")) {
              logger.info(
                {
                  applicationId,
                  memberId,
                },
                "No application credit to claim - no payment received before approval"
              );
            } else if (
              err.message?.includes("duplicate") ||
              err.message?.includes("E11000") ||
              err.code === 11000
            ) {
              logger.info(
                {
                  applicationId,
                  memberId,
                  claimDocNo,
                  error: err.message,
                },
                "Credit claim failed due to duplicate - likely already exists (idempotency)"
              );
            } else {
              logger.warn(
                {
                  applicationId,
                  memberId,
                  error: err.message,
                },
                "Failed to claim application credit"
              );
            }
          }
        };

        try {
          await claimApplicationCredit(claimReq, claimRes, claimNext);
        } catch (claimError) {
          if (
            claimError.message?.includes("No credit entry found") ||
            claimError.statusCode === 404
          ) {
            logger.info(
              {
                applicationId,
                memberId,
              },
              "No application credit to claim - no payment received before approval"
            );
          } else if (
            claimError.message?.includes("duplicate") ||
            claimError.message?.includes("E11000") ||
            claimError.code === 11000
          ) {
            logger.info(
              {
                applicationId,
                memberId,
                claimDocNo,
                error: claimError.message,
              },
              "Credit claim failed due to duplicate - likely already exists (idempotency)"
            );
          } else {
            logger.warn(
              {
                applicationId,
                memberId,
                error: claimError.message,
              },
              "Failed to claim application credit"
            );
          }
        }
      }

      // Keep historical refunds aligned with member after application approval claim.
      await associateRefundsWithMember({ tenantId, applicationId, memberId });
      try {
        const byApp = await relinkRefundGlFromApplicationToMember({
          applicationId,
          memberId,
          tenantId,
        });
        const byDoc = await relinkPostedRefundGlFromRefundDocuments({
          tenantId,
          applicationId,
          memberId,
        });
        const n = (byApp.updated || 0) + (byDoc.updated || 0);
        if (n > 0) {
          logger.info(
            {
              tenantId,
              applicationId,
              memberId,
              refundGlRelinkedByApplication: byApp.updated,
              refundGlRelinkedFromRefundDocs: byDoc.updated,
            },
            "Relinked refund GL journals and materialized balances to member",
          );
        }
      } catch (err) {
        logger.warn(
          {
            tenantId,
            applicationId,
            memberId,
            error: err.message,
          },
          "Failed to relink refund GL / materialized balances to member",
        );
      }
    }
  } catch (error) {
    logger.error(
      { error: error.message, memberId, applicationId },
      "Error claiming application credit for member"
    );
  }
}

export const defaultMemberInvoiceDeps = {
  ...memberInvoiceJobDefaults,
  logger,
  // D6: the credit claim is a step of the job (retried, never swallowed)
  work: (job) => postMembershipInvoiceAndClaimForJob(job),
  afterInvoice: (job) => relinkRefundsAfterClaim({ tenantId: job.tenantId, applicationId: job.applicationId, memberId: job.memberId }),
  // a message for a job completed BEFORE this change (or whose applicationId arrived later): the previous
  // best-effort claim, unchanged (not a new automatic correction; idempotent by CLAIM-<applicationId>)
  afterCompletedMessage: (job) => claimCreditAndRelink({ tenantId: job.tenantId, applicationId: job.applicationId, memberId: job.memberId }),
};

/**
 * members.subscription.current.updated.v1: the membership invoice (D5, owner 2027-01-01: durable recovery and
 * idempotent invoice posting). The invoice is a durable job (services/memberInvoiceJob.service.js), stored before
 * anything is priced or posted; this message is acknowledged only once it is stored (until then it stays
 * unacknowledged, so the broker redelivers it after a crash). Then one attempt runs now; a failed attempt is retried
 * by the recovery sweep on the stored schedule, or frozen for finance review. The application credit is claimed
 * once the invoice exists (or none is due), as before.
 * A message for an invoice whose job already exists adds no invoice: completed -> only the credit claim (a payment
 * may have arrived since); pending -> the attempt runs only if it is due; frozen for review -> nothing (reported
 * again: finance decides; a frozen job is never resumed automatically).
 */
export async function handleMemberCreated(payload, deps = defaultMemberInvoiceDeps) {
  // Outside the try: a tenant mismatch must propagate to the consumer (retry -> DLQ
  // quarantine) rather than be swallowed.
  const tenantId = resolveLedgerEventTenant(payload, {
    logger,
    eventType: "members.subscription.current.updated.v1",
  });
  const {
    applicationId,
    memberId,
    subscriptionId,
    profileId,
    effective,
    subscriptionAttributes,
  } = payload.data || payload;

  // Envelope tenant is canonical (subscription-service sets it only on the envelope);
  // data.tenantId is a fallback. Never post billing without a tenant.
  if (!tenantId) {
    logger.error(
      { applicationId, memberId, subscriptionId, profileId, eventId: payload?.eventId },
      "Subscription current updated without tenantId (envelope or data) - billing skipped",
    );
    return;
  }

  if (!subscriptionId) {
    logger.warn(
      { applicationId, memberId, profileId },
      "Missing subscriptionId on subscription current updated — cannot key invoice idempotently"
    );
    return;
  }

  if (
    memberId == null ||
    (typeof memberId === "string" && memberId.trim() === "")
  ) {
    logger.warn(
      { applicationId, subscriptionId, profileId },
      "Billing deferred: memberId (membership number) required — invoice and claim run only after membership number is on the event"
    );
    return;
  }

  logger.info(
    { applicationId, memberId, profileId, subscriptionId },
    "Subscription current updated — creating invoice on memberId (claim when applicationId also present)"
  );

  // Intake, outside any catch: if the job cannot be stored the message is not acknowledged.
  const input = membershipInvoiceInput({ applicationId, subscriptionId, effective, subscriptionAttributes, now: deps.now() });
  const job = await acceptMemberInvoiceJob(
    {
      tenantId,
      invoiceKey: input.invoiceKey,
      doc: {
        applicationId: applicationId ?? null,
        subscriptionId: String(subscriptionId),
        memberId: String(memberId),
        profileId: profileId ?? null,
        messageEventId: payload?.eventId ?? null,
        categoryName: input.categoryName,
        dateJoined: input.dateJoined,
        subscriptionDetails: input.subscriptionDetails,
        postingDate: input.postingDate,
        docNo: input.docNo,
      },
    },
    deps,
  );

  try {
    if (job.status === "completed") {
      // The invoice exists (or none is due): a later message only claims the application credit.
      const later = deps.afterCompletedMessage ?? deps.afterInvoice;
      if (later) await later({ ...job, applicationId: applicationId ?? job.applicationId, memberId: String(memberId) });
    } else if (job.status === "review") {
      (deps.logger || logger).error(
        { alert: "MEMBER_INVOICE_REVIEW_PENDING", tenantId, jobId: String(job._id), invoiceKey: job.invoiceKey, docNo: job.docNo, frozenCode: job.frozenCode },
        "Membership invoice frozen for finance review - this message adds no work"
      );
    } else {
      await runMemberInvoiceJobAttempt({ jobId: job._id, tenantId }, deps);
    }
  } catch (error) {
    logger.error(
      { error: error.message, memberId, applicationId },
      "Error handling member created event"
    );
  }
}

/** The membership invoice recovery sweep (due retries, claims whose worker died). */
export function runDueMemberInvoiceJobsNow(opts = {}, deps = defaultMemberInvoiceDeps) {
  return runDueMemberInvoiceJobs(opts, deps);
}

let invoiceSweepTimer = null;
let invoiceSweepStopped = true;
export function startMemberInvoiceRecoveryCron({ intervalMs = Number(process.env.MEMBER_INVOICE_RECOVERY_INTERVAL_MS || 60e3) } = {}) {
  if (!invoiceSweepStopped) return;
  invoiceSweepStopped = false;
  const tick = async () => {
    if (invoiceSweepStopped) return;
    try {
      const r = await runDueMemberInvoiceJobs({}, defaultMemberInvoiceDeps);
      if (r.ran) logger.info({ ran: r.ran }, "member invoice recovery sweep");
    } catch (err) {
      logger.error({ err: err?.message }, "member invoice recovery sweep failed");
    }
    if (!invoiceSweepStopped) invoiceSweepTimer = setTimeout(tick, intervalMs);
    invoiceSweepTimer?.unref?.(); // never keeps the process alive on its own
  };
  invoiceSweepTimer = setTimeout(tick, intervalMs);
  invoiceSweepTimer.unref?.();
}
export function stopMemberInvoiceRecoveryCron() {
  invoiceSweepStopped = true;
  if (invoiceSweepTimer) clearTimeout(invoiceSweepTimer);
  invoiceSweepTimer = null;
}
