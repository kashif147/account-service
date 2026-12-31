// Protocol-2 batch payment posting (permanent posting protection, owner 2026-12-29;
// docs/design/BATCH_POSTING_PERMANENT_FIX.md 2.1-2.5). One database transaction per payment holds:
//   1. the worker-claim fence: a conditional write on the batch (claim id + protocol), FIRST, so a worker
//      whose claim was revoked or taken over cannot commit (a concurrent revoke conflicts and the retried
//      transaction then finds the claim gone);
//   2. the durable posting state (batchPaymentPostings, unique posting key and batch+payment);
//   3. the ledger entry (deterministic docNo, unique {tenantId, docNo}), its member-balance roll-up and its
//      journal event (outbox), written by postBalancedJournal inside this transaction.
// All or none commit. A payment that already has its posting state is never posted again. A GL entry under
// the payment's docNo without its posting state is an integrity failure (never treated as a replay).
// Only the row's own validation refusals become row failures ("rejected", recorded durably with the fence).
// A ledger refusal stops the batch (BATCH_POSTING_REFUSED). Claim loss, integrity failures and everything else (transactions unavailable, an unresolved commit, network) stop the
// batch: they are thrown, never counted as failed rows.
import BatchDetail from "../models/batch.detail.model.js";
import BatchPaymentPosting from "../models/batchPaymentPosting.model.js";
import GLTransaction from "../models/glTransaction.model.js";
import {
  postBalancedJournal,
  withLedgerTransaction,
  BatchClaimLostError,
  isUncertainCommit,
  isDuplicateKeyError,
  resolveBatchClearingCode,
} from "../controllers/journal.controller.js";
import { buildMemberReceiptCreditEntries } from "../helpers/paymentReceiptAllocation.js";
import { paymentMethodFromBatchType } from "../helpers/financeAuditActions.js";

export const BATCH_POSTING_PROTOCOL = 2;

export const postingKeyFor = (batchDetailId, paymentId) => `bp:v2:${batchDetailId}:${paymentId}`;
export const docNoFor = (batchDetailId, paymentId) => `batch-v2-${batchDetailId}-${paymentId}`;
export const docNoPrefixFor = (batchDetailId) => `batch-v2-${batchDetailId}-`;

/** A ledger or posting-state inconsistency: the batch stops and is referred to finance. */
export class BatchIntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = "BatchIntegrityError";
    this.code = "BATCH_INTEGRITY_FAILURE";
  }
}

/** Processing cannot continue safely (not a row failure): the batch stops as interrupted. */
export class BatchInterruptedError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "BatchInterruptedError";
    this.code = "BATCH_PROCESSING_INTERRUPTED";
    if (cause) this.cause = cause;
  }
}

/** Every payment must carry its own, distinct _id (it is the posting key). @returns {string|null} reason */
export function checkPaymentIds(batchPayments) {
  const seen = new Set();
  for (let i = 0; i < batchPayments.length; i += 1) {
    const id = batchPayments[i]?._id;
    if (id == null || String(id).trim() === "") return `payment ${i + 1} has no id`;
    const k = String(id);
    if (seen.has(k)) return `payment ${i + 1} repeats the id of an earlier payment`;
    seen.add(k);
  }
  return null;
}

/** Deterministic row validation (the same answer on every attempt). */
function validateRow(row) {
  const membershipNumber = row?.membershipNumber ?? row?.fileRow?.membershipNumber;
  const amount = row?.fileRow?.valueForPeriodSelected ?? row?.valueForPeriodSelected;
  if (!membershipNumber) return { reason: "membershipNumber missing" };
  if (amount == null || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
    return { membershipNumber: String(membershipNumber), reason: "valueForPeriodSelected missing or not positive" };
  }
  return { membershipNumber: String(membershipNumber), amount: Number(amount) };
}

/** The ledger refused the posting (e.g. an unknown account): batch-wide, so the batch stops (not retried). */
export class BatchPostingRefusedError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "BatchPostingRefusedError";
    this.code = "BATCH_POSTING_REFUSED";
    if (cause) this.cause = cause;
  }
}
// Only the row's own checks (validateRow) make a row "rejected". A ledger 4xx (unknown account, unbalanced,
// a guardrail) is usually batch-wide (configuration), so it stops the batch instead of rejecting every row.
const isLedgerRefusal = (err) => Number.isInteger(err?.status) && err.status >= 400 && err.status < 500;

/**
 * Post one batch payment under protocol 2.
 * @returns {Promise<{state: "posted"|"rejected", replayed: boolean, docNo?: string, reason?: string}>}
 * @throws BatchClaimLostError | BatchIntegrityError | BatchInterruptedError
 */
export async function postBatchPaymentV2({ batch, claimId, payment, index, paymentDate }) {
  const tenantId = batch?.tenantId != null ? String(batch.tenantId).trim() : "";
  const batchDetailId = batch?._id != null ? String(batch._id) : "";
  // never unfenced: protocol 2 posts only for a batch, under the caller's claim
  if (!tenantId || !batchDetailId || !claimId || payment?._id == null) {
    throw new BatchInterruptedError("protocol-2 posting needs a tenant, a batch, a claim and a payment id");
  }
  const paymentId = String(payment._id);
  const postingKey = postingKeyFor(batchDetailId, paymentId);
  const docNo = docNoFor(batchDetailId, paymentId);
  const rowIndex = payment?.fileRow?.rowIndex ?? payment?.rowIndex ?? index + 1;
  const owned = {
    _id: batch._id,
    isDeleted: false,
    batchStatus: "processing_in_progress",
    processingClaimId: claimId,
    postingProtocol: BATCH_POSTING_PROTOCOL,
  };
  const base = { tenantId, batchDetailId, paymentId, postingKey, rowIndex, claimId };
  const v = validateRow(payment);

  async function fenceAndPrior(session) {
    const fenced = await BatchDetail.updateOne(owned, { $set: { processingProgressAt: new Date() } }, { session });
    if (fenced.matchedCount !== 1) throw new BatchClaimLostError(batchDetailId);
    return BatchPaymentPosting.findOne({ tenantId, postingKey }).session(session).lean();
  }

  async function recordRejected(reason) {
    return withLedgerTransaction(async (session) => {
      const prior = await fenceAndPrior(session);
      if (prior) return { state: prior.state, replayed: true, docNo: prior.docNo ?? undefined, reason: prior.reason ?? undefined };
      await BatchPaymentPosting.create(
        [{ ...base, state: "rejected", membershipNumber: v.membershipNumber ?? null, amount: v.amount ?? null, reason }],
        { session },
      );
      return { state: "rejected", replayed: false, reason };
    });
  }

  let afterCommit = [];
  try {
    if (v.reason) return await recordRejected(v.reason);
    const out = await withLedgerTransaction(async (session) => {
      afterCommit = []; // this attempt's post-commit work only (the callback may be re-run)
      const prior = await fenceAndPrior(session);
      if (prior) return { state: prior.state, replayed: true, docNo: prior.docNo ?? undefined, reason: prior.reason ?? undefined };
      const orphan = await GLTransaction.findOne({ tenantId, docNo }).session(session).select("_id").lean();
      if (orphan) throw new BatchIntegrityError(`ledger entry ${docNo} exists without its posting state`);
      // built inside the transaction: the allocation reads the balances this posting commits against
      const creditLines = await buildMemberReceiptCreditEntries(v.membershipNumber, v.amount, paymentDate, { tenantId, session });
      const memo = [
        batch.description ? `Batch: ${String(batch.description).trim()}` : null,
        batch.referenceNumber ? `Ref: ${String(batch.referenceNumber).trim()}` : null,
        `Member: ${v.membershipNumber} Row: ${rowIndex}`,
      ].filter(Boolean);
      await postBalancedJournal({
        date: paymentDate,
        userId: batch.createdBy || batch.queuedBy || undefined,
        tenantId,
        profileId: payment?.profileId ? String(payment.profileId) : undefined,
        docType: "Receipt",
        docNo,
        memo: memo.join(" | "),
        lines: [{ accountCode: resolveBatchClearingCode(batch.type), dc: "D", amount: v.amount }, ...creditLines],
        operation: "batch_payment",
        paymentMethod: paymentMethodFromBatchType(batch.type),
        batchType: batch.type,
        batchName: batch.description ? String(batch.description).trim() : undefined,
        batchDetailId,
        settlement: { provider: "batch", status: "PENDING" },
        session,
        afterCommit,
      });
      await BatchPaymentPosting.create(
        [{ ...base, state: "posted", docNo, membershipNumber: v.membershipNumber, amount: v.amount }],
        { session },
      );
      return { state: "posted", replayed: false, docNo };
    });
    if (out.state === "posted" && !out.replayed) for (const f of afterCommit) f();
    return out;
  } catch (err) {
    if (err instanceof BatchClaimLostError || err instanceof BatchIntegrityError || err instanceof BatchInterruptedError || err instanceof BatchPostingRefusedError) throw err;
    if (isUncertainCommit(err) || isDuplicateKeyError(err)) {
      // resolved by the posting key, never guessed: its state committed with the ledger entry or not at all
      const committed = await BatchPaymentPosting.findOne({ tenantId, postingKey }).read("primary").lean();
      if (committed) {
        if (committed.state === "posted" && isUncertainCommit(err)) for (const f of afterCommit) f();
        return { state: committed.state, replayed: true, docNo: committed.docNo ?? undefined, reason: committed.reason ?? undefined };
      }
      const orphan = await GLTransaction.findOne({ tenantId, docNo }).read("primary").select("_id").lean();
      if (orphan) throw new BatchIntegrityError(`ledger entry ${docNo} exists without its posting state`);
      throw new BatchInterruptedError(`payment ${paymentId}: commit outcome unresolved (not committed)`, err);
    }
    if (isLedgerRefusal(err)) throw new BatchPostingRefusedError(`payment ${paymentId}: refused by the ledger: ${err.message || err.code}`, err);
    throw new BatchInterruptedError(`payment ${paymentId}: ${err?.code || err?.name || "error"}: ${err?.message || err}`, err);
  }
}

/** Counts from the durable posting state (never from memory: a later run continues them). */
export async function postingCounts(tenantId, batchDetailId) {
  const [posted, rejected] = await Promise.all([
    BatchPaymentPosting.countDocuments({ tenantId: String(tenantId), batchDetailId: String(batchDetailId), state: "posted" }),
    BatchPaymentPosting.countDocuments({ tenantId: String(tenantId), batchDetailId: String(batchDetailId), state: "rejected" }),
  ]);
  return { posted, rejected };
}

/**
 * Integrity check of a protocol-2 batch (read-only): every ledger entry under the batch's docNo prefix has
 * exactly its posting state and the reverse, each posting matches a payment of the batch (member, amount),
 * and the posted amount equals the ledger's clearing debits. @returns {Promise<string[]>} problems (empty = ok)
 */
export async function checkBatchPostingIntegrity(batch) {
  const tenantId = String(batch.tenantId);
  const batchDetailId = String(batch._id);
  const problems = [];
  const postings = await BatchPaymentPosting.find({ tenantId, batchDetailId }).lean();
  const prefix = docNoPrefixFor(batchDetailId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entries = await GLTransaction.find({ tenantId, docNo: { $regex: `^${prefix}` } }).select("docNo entries").lean();
  const byDoc = new Map(entries.map((e) => [e.docNo, e]));
  const payments = new Map((batch.batchPayments || []).map((p) => [String(p._id), p]));
  const clearing = resolveBatchClearingCode(batch.type);
  const postedDocs = new Set();
  for (const p of postings) {
    const pay = payments.get(p.paymentId);
    if (!pay) problems.push(`posting ${p.postingKey} names no payment of the batch`);
    if (p.state !== "posted") continue;
    postedDocs.add(p.docNo);
    const e = byDoc.get(p.docNo);
    if (!e) {
      problems.push(`posting ${p.postingKey} has no ledger entry ${p.docNo}`);
      continue;
    }
    const v = validateRow(pay || {});
    const debit = (e.entries || []).filter((l) => l.dc === "D" && l.accountCode === clearing).reduce((a, l) => a + Number(l.amount || 0), 0);
    if (pay && (v.membershipNumber !== p.membershipNumber || v.amount !== p.amount)) problems.push(`posting ${p.postingKey} differs from its payment`);
    if (debit !== p.amount) problems.push(`ledger entry ${p.docNo} debit ${debit} differs from the posted amount ${p.amount}`);
  }
  for (const e of entries) if (!postedDocs.has(e.docNo)) problems.push(`ledger entry ${e.docNo} exists without its posting state`);
  return problems;
}
