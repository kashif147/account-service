import MaterializedBalance from "../models/materializedBalance.model.js";
import { requireTenantId } from "./tenantScope.js";
import { resolveMemberBalanceKeys } from "./memberIdentityResolver.js";

/**
 * Split a member cash receipt (cents) across 1400 buckets then 2020 advance.
 * Uses materialized 1400 debit balances per bucket (amount > 0 = member owes).
 * When nothing is owed on 1400 arrears+current, the full payment credits 2020 advance.
 *
 * @param {number} amountCents
 * @param {number} owedArrearsCents
 * @param {number} owedCurrentCents
 */
export function allocateMemberReceiptAmounts(
  amountCents,
  owedArrearsCents,
  owedCurrentCents,
) {
  const pay = Math.max(0, Math.floor(Number(amountCents) || 0));
  const a = Math.max(0, Math.floor(Number(owedArrearsCents) || 0));
  const c = Math.max(0, Math.floor(Number(owedCurrentCents) || 0));
  const totalOwed = a + c;
  if (totalOwed <= 0) {
    return { toArrears1400: 0, toCurrent1400: 0, toAdvance2020: pay };
  }
  let rem = pay;
  const toArrears1400 = Math.min(rem, a);
  rem -= toArrears1400;
  const toCurrent1400 = Math.min(rem, c);
  rem -= toCurrent1400;
  return { toArrears1400, toCurrent1400, toAdvance2020: rem };
}

/**
 * Split refund remainder (after 2020 advance) across 1400 — mirror of receipt order reversed:
 * **current → arrears** (unwind the last-applied payment buckets first).
 *
 * @param {number} amountCents
 * @param {number} owedCurrentCents — cap for current bucket DR
 * @param {number} owedArrearsCents — cap for arrears bucket DR
 */
export function allocateMemberRefund1400Amounts(
  amountCents,
  owedCurrentCents,
  owedArrearsCents,
) {
  const pay = Math.max(0, Math.floor(Number(amountCents) || 0));
  const curCap = Math.max(0, Math.floor(Number(owedCurrentCents) || 0));
  const arrCap = Math.max(0, Math.floor(Number(owedArrearsCents) || 0));
  if (pay <= 0) {
    return { toCurrent1400: 0, toArrears1400: 0, overflowCurrent: 0 };
  }
  let rem = pay;
  const toCurrent1400 = Math.min(rem, curCap);
  rem -= toCurrent1400;
  const toArrears1400 = Math.min(rem, arrCap);
  rem -= toArrears1400;
  return {
    toCurrent1400,
    toArrears1400,
    overflowCurrent: rem,
  };
}

function sumOwed1400Rows(rows, { netAcrossRows = false } = {}) {
  let arrears = 0;
  let current = 0;
  for (const r of rows) {
    const amt = Number(r.amount) || 0;
    const amount = netAcrossRows ? amt : amt > 0 ? amt : 0;
    if (r.bucket === "arrears") arrears += amount;
    else if (r.bucket === "current") current += amount;
  }

  if (netAcrossRows) {
    arrears = Math.max(0, arrears);
    current = Math.max(0, current);
  }
  return { arrears, current };
}

/**
 * Sum owed 1400 across **all calendar years** (matches reminder eligibility snapshot).
 * @param {string} memberId
 * @param {{ req?: object, ledgerDomain?: "membership"|"events" }} [options] - `ledgerDomain`
 *   (default "membership") keeps this from summing events/courses 1400 activity into a
 *   membership arrears/current figure now that MaterializedBalance splits rows by domain.
 * @returns {Promise<{ arrears: number, current: number }>}
 */
export async function memberOwed1400AllYears(memberId, options = {}) {
  const { req, ledgerDomain = "membership", session = null } = options;
  const tenantId = requireTenantId(options.tenantId || req);
  const mid = String(memberId || "").trim();
  if (!mid) return { arrears: 0, current: 0 };

  const balanceKeys = await resolveMemberBalanceKeys(mid, req);
  const query = MaterializedBalance.find({
    tenantId,
    memberId: { $in: balanceKeys },
    accountCode: "1400",
    bucket: { $in: ["arrears", "current"] },
    ledgerDomain,
  });
  // optional ledger transaction: the allocation then reads the balances the posting commits against
  if (session) query.session(session);
  const rows = await query.lean();

  return sumOwed1400Rows(rows, { netAcrossRows: true });
}

/**
 * @param {string} memberId
 * @param {number} year
 * @param {{ req?: object, ledgerDomain?: "membership"|"events" }} [options]
 * @returns {Promise<{ arrears: number, current: number }>}
 */
export async function memberOwed1400ByBucket(memberId, year, options = {}) {
  const { req, ledgerDomain = "membership" } = options;
  const tenantId = requireTenantId(options.tenantId || req);
  const mid = String(memberId || "").trim();
  if (!mid || !Number.isFinite(year))
    return { arrears: 0, current: 0 };

  const balanceKeys = await resolveMemberBalanceKeys(mid, req);
  const rows = await MaterializedBalance.find({
    tenantId,
    memberId: { $in: balanceKeys },
    accountCode: "1400",
    year,
    bucket: { $in: ["arrears", "current"] },
    ledgerDomain,
  }).lean();

  return sumOwed1400Rows(rows);
}

/**
 * GL credit lines (member-tracked) for a member receipt; amounts sum to amountCents.
 * @param {string} memberId
 * @param {number} amountCents
 * @param {string|Date} dateInput
 * @returns {Promise<object[]>}
 */
export async function buildMemberReceiptCreditEntries(
  memberId,
  amountCents,
  dateInput,
  { tenantId, session = null } = {},
) {
  const tid = requireTenantId(tenantId);
  const mid = String(memberId || "").trim();
  const cents = Math.max(0, Math.round(Number(amountCents) || 0));
  if (!mid || cents <= 0) return [];

  const { arrears, current } = await memberOwed1400AllYears(mid, { tenantId: tid, session });
  const { toArrears1400, toCurrent1400, toAdvance2020 } =
    allocateMemberReceiptAmounts(cents, arrears, current);

  const lines = [];
  if (toArrears1400 > 0) {
    lines.push({
      accountCode: "1400",
      dc: "C",
      amount: toArrears1400,
      memberId: mid,
      periodBucket: "arrears",
    });
  }
  if (toCurrent1400 > 0) {
    lines.push({
      accountCode: "1400",
      dc: "C",
      amount: toCurrent1400,
      memberId: mid,
      periodBucket: "current",
    });
  }
  if (toAdvance2020 > 0) {
    lines.push({
      accountCode: "2020",
      dc: "C",
      amount: toAdvance2020,
      memberId: mid,
      periodBucket: "advance",
    });
  }
  return lines;
}

/**
 * Apply member credit (2020) to outstanding AR (1400) — no cash clearing leg.
 */
export async function buildMemberApplyCreditEntries(
  memberId,
  amountCents,
  dateInput,
  { tenantId } = {},
) {
  const tid = requireTenantId(tenantId);
  const mid = String(memberId || "").trim();
  const requested = Math.max(0, Math.round(Number(amountCents) || 0));
  if (!mid || requested <= 0) return [];

  const year = new Date(dateInput).getFullYear();
  const available = await member2020AdvanceCreditCents(mid, year, { tenantId: tid });
  const apply = Math.min(requested, available);
  if (apply <= 0) return [];

  const { arrears, current } = await memberOwed1400AllYears(mid, { tenantId: tid });
  const owed = Math.max(0, arrears) + Math.max(0, current);
  if (owed <= 0) return [];

  const capped = Math.min(apply, owed);
  const { toArrears1400, toCurrent1400 } = allocateMemberReceiptAmounts(
    capped,
    arrears,
    current,
  );
  const to1400 = toArrears1400 + toCurrent1400;
  if (to1400 <= 0) return [];

  const lines = [
    {
      accountCode: "2020",
      dc: "D",
      amount: to1400,
      memberId: mid,
      periodBucket: "advance",
    },
  ];
  if (toArrears1400 > 0) {
    lines.push({
      accountCode: "1400",
      dc: "C",
      amount: toArrears1400,
      memberId: mid,
      periodBucket: "arrears",
    });
  }
  if (toCurrent1400 > 0) {
    lines.push({
      accountCode: "1400",
      dc: "C",
      amount: toCurrent1400,
      memberId: mid,
      periodBucket: "current",
    });
  }
  return lines;
}

/**
 * Credit balance on 2020 advance (cents). MatBal amount < 0 means credit.
 * @param {string} memberId
 * @param {number} year
 */
export async function member2020AdvanceCreditCents(memberId, year, { tenantId } = {}) {
  const tid = requireTenantId(tenantId);
  const mid = String(memberId || "").trim();
  if (!mid || !Number.isFinite(year)) return 0;
  // Always membership: this backs buildMemberApplyCreditEntries/buildMemberRefundDebitEntries,
  // membership-only flows - must not pull in a member-attendee's events/courses 2020 credit now
  // that MaterializedBalance splits rows by ledgerDomain (see materializedBalance.model.js).
  const rows = await MaterializedBalance.find({
    tenantId: tid,
    memberId: mid,
    accountCode: "2020",
    bucket: "advance",
    year,
    ledgerDomain: "membership",
  }).lean();
  let credit = 0;
  for (const r of rows) {
    const amt = Number(r.amount) || 0;
    if (amt < 0) credit += -amt;
  }
  return credit;
}

/**
 * GL debit lines for a member refund: DR 2020 advance first, then DR 1400
 * **current → arrears** (reverse of receipt allocation on 1400).
 */
export async function buildMemberRefundDebitEntries(
  memberId,
  amountCents,
  dateInput,
  { tenantId } = {},
) {
  const tid = requireTenantId(tenantId);
  const mid = String(memberId || "").trim();
  const cents = Math.max(0, Math.round(Number(amountCents) || 0));
  if (!mid || cents <= 0) return [];

  const year = new Date(dateInput).getFullYear();
  const advCredit = await member2020AdvanceCreditCents(mid, year, { tenantId: tid });
  const d2020Adv = Math.min(cents, advCredit);
  const rem = cents - d2020Adv;

  const { arrears: owedArrears, current: owedCurrent } =
    await memberOwed1400AllYears(mid, { tenantId: tid });
  const { toCurrent1400, toArrears1400, overflowCurrent } =
    allocateMemberRefund1400Amounts(rem, owedCurrent, owedArrears);
  const totalCurrentDr = toCurrent1400 + overflowCurrent;

  const lines = [];
  if (d2020Adv > 0) {
    lines.push({
      accountCode: "2020",
      dc: "D",
      amount: d2020Adv,
      memberId: mid,
      periodBucket: "advance",
    });
  }
  if (totalCurrentDr > 0) {
    lines.push({
      accountCode: "1400",
      dc: "D",
      amount: totalCurrentDr,
      memberId: mid,
      periodBucket: "current",
    });
  }
  if (toArrears1400 > 0) {
    lines.push({
      accountCode: "1400",
      dc: "D",
      amount: toArrears1400,
      memberId: mid,
      periodBucket: "arrears",
    });
  }
  return lines;
}
