// Validation-failed batches (owner 2026-12-29): a batch refused BEFORE any financial posting starts
// (its payment ids cannot serve as posting keys, or it has no payments) is not "failed": it gets its own
// status, `validation_failed`, without the permanent `processingFailedAt` marker and without
// `requiresReconciliation`. It is never returned to pending automatically. A finance user may reset it
// to pending (POST /batch-details/reset-validation/:id) only once the system has positively
// established that nothing of it reached the ledger: no posting state, no protocol-2 ledger entry
// under its docNo prefix, no old-protocol ledger entry carrying its reference, posting never started.
// Balance roll-ups are written only in the same transaction as their ledger entry, so no ledger entry
// means no balance update. When any of this cannot be established (a read fails, the ledger gate is not
// ready) nothing changes; when it is contradicted the batch is frozen for reconciliation.
import GLTransaction from "../models/glTransaction.model.js";
import BatchPaymentPosting from "../models/batchPaymentPosting.model.js";
import { docNoPrefixFor } from "./batch.posting.v2.service.js";

export const BATCH_VALIDATION_FAILED = "validation_failed";

const escapeRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Old-protocol (random docNo) ledger entries whose memo names this batch's reference. */
export async function legacyBatchLedgerEntries(tenantId, batch) {
  const ref = String(batch?.referenceNumber || "").trim();
  if (!ref) return 0;
  return GLTransaction.countDocuments({
    tenantId,
    docNo: { $regex: "^batch-(?!v2-)" },
    memo: { $regex: `Ref: ${escapeRegex(ref)}( \\||$)` },
  }).read("primary");
}

/**
 * Positively establish that nothing of this batch was posted. Returns the list of findings that
 * contradict it (empty: nothing posted). Throws when a check cannot be made: the caller must then
 * treat the outcome as uncertain and change nothing.
 */
export async function findPostedTraces(tenantId, batch) {
  if (!tenantId || !batch?._id) throw new Error("findPostedTraces: tenant and batch are required");
  const batchDetailId = String(batch._id);
  const found = [];
  if (batch.postingStartedAt != null) found.push("posting had started");
  if (Array.isArray(batch.postingRefs) && batch.postingRefs.length) found.push(`${batch.postingRefs.length} old-protocol posting reference(s) recorded`);
  const [postings, v2Ledger, legacyLedger] = await Promise.all([
    BatchPaymentPosting.countDocuments({ tenantId, batchDetailId }).read("primary"),
    GLTransaction.countDocuments({ tenantId, docNo: { $regex: `^${escapeRegex(docNoPrefixFor(batchDetailId))}` } }).read("primary"),
    legacyBatchLedgerEntries(tenantId, batch),
  ]);
  if (postings) found.push(`${postings} payment posting state(s)`);
  if (v2Ledger) found.push(`${v2Ledger} ledger entr(y/ies) under the batch's docNo prefix`);
  if (legacyLedger) found.push(`${legacyLedger} old-protocol ledger entr(y/ies) carrying the batch's reference`);
  return found;
}
