// Protocol-2 batch posting (permanent posting protection, increment c; design 2.1-2.5): one transaction per
// payment with the claim fence, the durable posting state, the ledger entry, the balance roll-up and the
// journal event. Throwaway single-node replica set, fictional data.
// Run: npm run test:node -- src/tests/batchPostingProtocol2.test.mjs
import test, { after, beforeEach } from "node:test";
import { seedBatchDetail } from "./helpers/seedBatchDetail.mjs";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { mongoose, models, stop } = await startLedgerDb("batch_posting_protocol2_test");
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const { default: BatchPaymentPosting } = await import("../models/batchPaymentPosting.model.js");
const { runBatchProcessing } = await import("../services/batch.process.job.service.js");
const v2 = await import("../services/batch.posting.v2.service.js");
const { BatchClaimLostError } = await import("../controllers/journal.controller.js");
after(stop);

const { GL, MatBal, OutboxEvent } = models;
const BATCH_TYPE = BatchDetail.schema.path("type").enumValues[0];
const oid = () => new mongoose.Types.ObjectId();
let seq = 0;

async function newBatch({ amounts = [1000, 2000, 3000], status = "queued", extra = {} } = {}) {
  seq += 1;
  return seedBatchDetail(BatchDetail, {
    tenantId: TENANT,
    type: BATCH_TYPE,
    referenceNumber: `P2-REF-${seq}`,
    description: `Protocol 2 batch ${seq}`,
    batchDate: new Date("2026-06-01T00:00:00Z"),
    paymentDate: new Date("2026-06-01T00:00:00Z"),
    createdBy: "fictional-staff",
    batchStatus: status,
    batchPayments: amounts.map((a, i) => ({
      profileId: oid(),
      membershipNumber: `P2M${seq}-${i + 1}`,
      fullName: "Fictional Member",
      fileRow: { membershipNumber: `P2M${seq}-${i + 1}`, valueForPeriodSelected: a, rowIndex: i + 1 },
    })),
    ...extra,
  });
}
const reload = (b) => BatchDetail.findOne({ _id: b._id, tenantId: TENANT }).lean();
const postingsOf = (b) => BatchPaymentPosting.find({ tenantId: TENANT, batchDetailId: String(b._id) }).lean();
const glOf = (b) => GL.find({ tenantId: TENANT, docNo: { $regex: `^batch-v2-${b._id}-` } }).lean();
async function claim(b) {
  const claimId = `claim-${oid()}`;
  await BatchDetail.updateOne(
    { _id: b._id, tenantId: TENANT },
    { $set: { batchStatus: "processing_in_progress", processingClaimId: claimId, postingProtocol: 2, processingProgressAt: new Date() } },
  );
  return { claimId, batch: await reload(b) };
}
// balances equal the ledger for every member touched by these tests
async function assertBalancesMatchLedger() {
  const entries = await GL.find({ tenantId: TENANT }).lean();
  const sums = new Map();
  for (const e of entries) for (const l of e.entries) {
    if (!l.memberId) continue;
    const k = `${l.memberId}|${l.accountCode}`;
    sums.set(k, (sums.get(k) || 0) + (l.dc === "D" ? l.amount : -l.amount));
  }
  const bals = await MatBal.find({ tenantId: TENANT }).lean();
  const bsum = new Map();
  for (const r of bals) {
    const k = `${r.memberId}|${r.accountCode}`;
    bsum.set(k, (bsum.get(k) || 0) + r.amount);
  }
  for (const [k, v] of sums) assert.equal(Math.abs(bsum.get(k) || 0), Math.abs(v), `balance ${k}`);
}

beforeEach(async () => {
  for (const M of [GL, MatBal, OutboxEvent]) await M.deleteMany(M === OutboxEvent ? {} : { tenantId: TENANT });
  await BatchDetail.deleteMany({});
  await BatchPaymentPosting.deleteMany({ tenantId: TENANT });
});

test("a batch is processed under protocol 2: deterministic docNo, one posting state per payment, counts from the posting state", async () => {
  const b = await newBatch();
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.success, true, JSON.stringify(run));
  const after = await reload(b);
  assert.deepEqual([after.batchStatus, after.postingProtocol, after.processedTransactions, after.failedTransactions], ["processed", 2, 3, 0]);
  assert.equal((after.postingRefs || []).length, 0, "protocol 2 writes no per-payment references onto the batch document");
  const postings = await postingsOf(b);
  const entries = await glOf(b);
  assert.equal(postings.length, 3);
  for (const p of postings) {
    assert.equal(p.docNo, `batch-v2-${b._id}-${p.paymentId}`);
    assert.equal(p.postingKey, `bp:v2:${b._id}:${p.paymentId}`);
  }
  assert.deepEqual(new Set(entries.map((e) => e.docNo)), new Set(postings.map((p) => p.docNo)));
  assert.equal(await OutboxEvent.countDocuments({ eventKey: { $in: entries.map((e) => `journal.created:${TENANT}:${e.docNo}`) } }), 3);
  assert.deepEqual(await v2.checkBatchPostingIntegrity(after), []);
  await assertBalancesMatchLedger();
});

test("the same payment posted twice (retry, duplicate delivery, concurrent calls): exactly one ledger entry", async () => {
  const b = await newBatch({ amounts: [1500] });
  const { claimId, batch } = await claim(b);
  const pay = batch.batchPayments[0];
  const outs = await Promise.all([1, 2, 3].map(() =>
    v2.postBatchPaymentV2({ batch, claimId, payment: pay, index: 0, paymentDate: batch.paymentDate }).catch((e) => e)));
  assert.equal(outs.filter((o) => o?.state === "posted" && !o.replayed).length, 1, JSON.stringify(outs.map((o) => o?.state ?? o?.code)));
  assert.ok(outs.every((o) => o?.state === "posted"), "the others answer as replays");
  const again = await v2.postBatchPaymentV2({ batch, claimId, payment: pay, index: 0, paymentDate: batch.paymentDate });
  assert.deepEqual([again.state, again.replayed], ["posted", true]);
  assert.equal((await glOf(b)).length, 1);
  assert.equal((await postingsOf(b)).length, 1);
  await assertBalancesMatchLedger();
});

test("a claim revoked while a payment's transaction is open: that payment commits before the revoke lands, the next is fenced out", async () => {
  const b = await newBatch({ amounts: [1000, 1000] });
  const { claimId, batch } = await claim(b);
  // the revoke (a recovery's compare-and-set, outside any transaction) is issued while payment 1's
  // transaction holds the batch document (its fence write): it waits for that transaction to finish
  const realCreate = BatchPaymentPosting.create.bind(BatchPaymentPosting);
  let revoke = null;
  BatchPaymentPosting.create = async (...a) => {
    if (!revoke) revoke = BatchDetail.collection.updateOne({ _id: b._id, processingClaimId: claimId }, { $set: { processingClaimId: "revoked-by-recovery" } });
    return realCreate(...a);
  };
  const t0 = Date.now();
  let first;
  try {
    first = await v2.postBatchPaymentV2({ batch, claimId, payment: batch.batchPayments[0], index: 0, paymentDate: batch.paymentDate });
  } finally {
    BatchPaymentPosting.create = realCreate;
  }
  const r = await revoke;
  assert.equal(r.modifiedCount, 1, "the revoke applied after the payment's commit");
  assert.ok(Date.now() - t0 < 10000, "no wait on a server transaction timeout");
  assert.deepEqual([first.state, first.replayed], ["posted", false]);
  await assert.rejects(
    v2.postBatchPaymentV2({ batch, claimId, payment: batch.batchPayments[1], index: 1, paymentDate: batch.paymentDate }),
    (e) => e instanceof BatchClaimLostError,
  );
  assert.equal((await postingsOf(b)).length, 1, "exactly the payment committed before the revoke");
  assert.equal((await glOf(b)).length, 1, "no ledger entry without its posting state");
  await assertBalancesMatchLedger();
});

test("a run whose claim was revoked before it started posts nothing (fence), counts are not overwritten", async () => {
  const b = await newBatch({ amounts: [1000] });
  const { claimId, batch } = await claim(b);
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { batchStatus: "failed", processingFailedAt: new Date() } });
  await assert.rejects(
    v2.postBatchPaymentV2({ batch, claimId, payment: batch.batchPayments[0], index: 0, paymentDate: batch.paymentDate }),
    (e) => e instanceof BatchClaimLostError,
  );
  assert.equal((await glOf(b)).length, 0);
  assert.equal((await postingsOf(b)).length, 0);
});

test("payment ids missing or repeated: refused before posting, batch validation_failed (batchValidationFailed.test.mjs), nothing posted, no reconciliation needed", async () => {
  const b = await newBatch({ amounts: [1000, 2000] });
  const dup = b.batchPayments[0]._id;
  await BatchDetail.collection.updateOne({ _id: b._id }, { $set: { "batchPayments.1._id": dup } });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.success, false);
  assert.equal(run.code, "BATCH_PAYMENT_IDS_INVALID");
  const after = await reload(b);
  assert.equal(after.batchStatus, "validation_failed");
  assert.equal(after.processingFailedAt, null);
  assert.equal(after.requiresReconciliation, false);
  assert.match(after.processingFailureReason, /repeats the id/);
  assert.equal((await glOf(b)).length, 0);
  // the refused batch stays blocked: the job never processes it again
  const again = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(again.success, false);
  assert.equal((await glOf(b)).length, 0);
  assert.equal(v2.checkPaymentIds([{ _id: null }]), "payment 1 has no id");
});

test("a ledger entry under a payment's docNo without its posting state: integrity failure, batch frozen for finance, never posted over", async () => {
  const b = await newBatch({ amounts: [1000, 2000] });
  const orphanDoc = `batch-v2-${b._id}-${b.batchPayments[1]._id}`;
  await GL.collection.insertOne({ tenantId: TENANT, docNo: orphanDoc, docType: "Receipt", date: new Date(), entries: [] });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.success, false);
  assert.equal(run.code, "BATCH_INTEGRITY_FAILURE");
  const after = await reload(b);
  assert.equal(after.batchStatus, "failed");
  assert.equal(after.requiresReconciliation, true);
  assert.match(after.processingFailureReason, /exists without its posting state/);
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: orphanDoc }), 1, "the existing entry is not touched");
  assert.equal((await postingsOf(b)).length, 0, "stopped before posting anything more");
});

test("a posting state without its ledger entry: integrity failure before anything more is posted", async () => {
  const b = await newBatch({ amounts: [1000, 2000] });
  const p0 = b.batchPayments[0];
  await BatchPaymentPosting.collection.insertOne({
    tenantId: TENANT, batchDetailId: String(b._id), paymentId: String(p0._id), postingKey: `bp:v2:${b._id}:${p0._id}`,
    state: "posted", docNo: `batch-v2-${b._id}-${p0._id}`, membershipNumber: p0.membershipNumber, amount: 1000, claimId: "x",
  });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.code, "BATCH_INTEGRITY_FAILURE");
  assert.match((await reload(b)).processingFailureReason, /has no ledger entry/);
  assert.equal((await glOf(b)).length, 0);
});

test("validation refusals are durable row failures (rejected), counted once; the rest post and the batch completes", async () => {
  const b = await newBatch({ amounts: [1000, 2000, 3000] });
  // a row the ledger refuses (no member) and a row without a positive amount
  await BatchDetail.collection.updateOne({ _id: b._id }, { $set: { "batchPayments.1.fileRow.valueForPeriodSelected": 0 } });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.success, true, JSON.stringify(run));
  const after = await reload(b);
  assert.deepEqual([after.batchStatus, after.processedTransactions, after.failedTransactions], ["processed", 2, 1]);
  const postings = await postingsOf(b);
  assert.deepEqual(postings.map((p) => p.state).sort(), ["posted", "posted", "rejected"], JSON.stringify(postings.map((p) => p.reason)));
  const rej = postings.find((p) => p.state === "rejected");
  assert.equal(rej.docNo, null);
  assert.match(rej.reason, /not positive/);
  assert.equal((await glOf(b)).length, 2);
});

test("transactions unavailable mid-batch: the batch stops as interrupted (not failed rows) with a guarded retry scheduled; the retry posts the rest once", async () => {
  const b = await newBatch({ amounts: [1000, 2000, 3000] });
  const realCreate = GL.create.bind(GL);
  let n = 0;
  GL.create = async (...a) => {
    n += 1;
    if (n === 2) {
      const e = new Error("connection reset");
      e.name = "MongoNetworkError";
      throw e;
    }
    return realCreate(...a);
  };
  let run;
  try {
    run = await runBatchProcessing(String(b._id), TENANT, {});
  } finally {
    GL.create = realCreate;
  }
  assert.equal(run.success, false);
  assert.equal(run.interrupted, true);
  assert.equal(run.recoveryScheduled, true);
  assert.equal(run.failed, 0, "an infrastructure error is never a failed row");
  const after = await reload(b);
  assert.equal(after.batchStatus, "processing_in_progress");
  assert.equal(after.recoveryState, "pending");
  // scheduled, not begun: the attempt is counted when the retry is claimed (owner 2026-12-31)
  assert.equal(after.recoveryAttempts, 0);
  assert.equal(after.processingFailedAt, null);
  assert.equal((await glOf(b)).length, 1);
  assert.equal((await postingsOf(b)).length, 1);
  await assertBalancesMatchLedger();
  // the retry when due
  const { claimDueRecovery } = await import("../services/batch.guardedRecovery.service.js");
  await BatchDetail.updateOne({ _id: b._id, tenantId: TENANT }, { $set: { recoveryNotBefore: new Date(Date.now() - 1000) } });
  const claimId = `claim-${oid()}`;
  const claimed = await claimDueRecovery({ claimId });
  assert.ok(claimed);
  assert.equal(claimed.recoveryAttempts, 1, "counted when the retry begins");
  const resumed = await runBatchProcessing(String(b._id), TENANT, { alreadyClaimed: true, claimId });
  assert.equal(resumed.success, true, JSON.stringify(resumed));
  assert.equal((await reload(b)).batchStatus, "processed");
  assert.equal((await glOf(b)).length, 3);
  assert.equal((await postingsOf(b)).length, 3);
  await assertBalancesMatchLedger();
});

test("uncertain commit outcome: resolved by the posting key, never posted twice (committed, and not committed)", async () => {
  const { ClientSession } = await import("mongodb");
  const realWT = ClientSession.prototype.withTransaction;
  const labelled = () => {
    const e = new Error("simulated lost commit response");
    e.errorLabels = ["UnknownTransactionCommitResult"];
    e.hasErrorLabel = (l) => e.errorLabels.includes(l);
    return e;
  };
  // committed, but the response is lost
  const b = await newBatch({ amounts: [1000] });
  const { claimId, batch } = await claim(b);
  ClientSession.prototype.withTransaction = async function (fn, opts) {
    await realWT.call(this, fn, opts);
    throw labelled();
  };
  let out;
  try {
    out = await v2.postBatchPaymentV2({ batch, claimId, payment: batch.batchPayments[0], index: 0, paymentDate: batch.paymentDate });
  } finally {
    ClientSession.prototype.withTransaction = realWT;
  }
  assert.deepEqual([out.state, out.replayed], ["posted", true]);
  assert.equal((await glOf(b)).length, 1);
  // not committed (the transaction aborted), outcome reported as unknown
  const b2 = await newBatch({ amounts: [1000] });
  const c2 = await claim(b2);
  ClientSession.prototype.withTransaction = async function () {
    throw labelled();
  };
  try {
    await assert.rejects(
      v2.postBatchPaymentV2({ batch: c2.batch, claimId: c2.claimId, payment: c2.batch.batchPayments[0], index: 0, paymentDate: c2.batch.paymentDate }),
      (e) => e.code === "BATCH_PROCESSING_INTERRUPTED" && /unresolved/.test(e.message),
    );
  } finally {
    ClientSession.prototype.withTransaction = realWT;
  }
  assert.equal((await glOf(b2)).length, 0);
  assert.equal((await postingsOf(b2)).length, 0);
});

test("never unfenced: a protocol-2 posting without a claim or a payment id is refused", async () => {
  const b = await newBatch({ amounts: [1000] });
  const batch = await reload(b);
  await assert.rejects(
    v2.postBatchPaymentV2({ batch, claimId: null, payment: batch.batchPayments[0], index: 0, paymentDate: batch.paymentDate }),
    (e) => e.code === "BATCH_PROCESSING_INTERRUPTED",
  );
  await assert.rejects(
    v2.postBatchPaymentV2({ batch, claimId: "c", payment: { fileRow: { valueForPeriodSelected: 1 } }, index: 0, paymentDate: batch.paymentDate }),
    (e) => e.code === "BATCH_PROCESSING_INTERRUPTED",
  );
  assert.equal((await glOf(b)).length, 0);
});

test("a batch whose posting began under the previous protocol is not continued: frozen for finance", async () => {
  const b = await newBatch({ amounts: [1000], extra: { postingRefs: [{ index: 0, docNo: "batch-legacy-1", claimId: "old" }] } });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.code, "BATCH_INTEGRITY_FAILURE");
  const after = await reload(b);
  assert.equal(after.batchStatus, "failed");
  assert.equal(after.requiresReconciliation, true);
  assert.match(after.processingFailureReason, /previous protocol/);
  assert.equal((await glOf(b)).length, 0);
});

test("old-protocol ledger entries carrying the batch's reference (no write-ahead records): not continued, frozen for finance", async () => {
  const b = await newBatch({ amounts: [1000] });
  await GL.collection.insertOne({
    tenantId: TENANT, docNo: "batch-11111111-2222-3333-4444-555555555555", docType: "Receipt", date: new Date(),
    memo: `Batch: ${b.description} | Ref: ${b.referenceNumber} | Member: X Row: 1`, entries: [],
  });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.code, "BATCH_INTEGRITY_FAILURE");
  const after = await reload(b);
  assert.equal(after.batchStatus, "failed");
  assert.equal(after.requiresReconciliation, true);
  assert.match(after.processingFailureReason, /previous protocol carry this batch's reference/);
  assert.equal((await glOf(b)).length, 0);
  // a protocol-2 entry or another batch's reference does not count
  const b2 = await newBatch({ amounts: [1000] });
  assert.equal((await runBatchProcessing(String(b2._id), TENANT, {})).success, true);
});

test("the legacy 'processing' status is never claimed by the job", async () => {
  const b = await newBatch({ amounts: [1000], status: "processing" });
  const run = await runBatchProcessing(String(b._id), TENANT, {});
  assert.equal(run.success, false);
  assert.equal((await reload(b)).batchStatus, "processing");
  assert.equal((await glOf(b)).length, 0);
});

test("a ledger refusal (unknown clearing account) stops the batch as refused; rows are NOT all rejected", async () => {
  const { default: CoA } = await import("../models/coa.model.js");
  const clearing = (await import("../controllers/journal.controller.js")).resolveBatchClearingCode(BATCH_TYPE);
  const saved = await CoA.findOne({ tenantId: TENANT, code: clearing }).lean();
  await CoA.deleteOne({ tenantId: TENANT, code: clearing });
  let run;
  const b = await newBatch({ amounts: [1000, 2000] });
  try {
    run = await runBatchProcessing(String(b._id), TENANT, {});
  } finally {
    await CoA.collection.insertOne(saved);
  }
  assert.equal(run.success, false);
  assert.equal(run.code, "BATCH_POSTING_REFUSED");
  const after = await reload(b);
  assert.equal(after.batchStatus, "failed");
  assert.equal(after.requiresReconciliation, true);
  assert.match(after.processingFailureReason, /Unknown account/);
  assert.equal((await postingsOf(b)).length, 0, "no row was recorded as rejected");
  assert.equal(after.failedTransactions, 0);
});

test("the old random-docNo batch posting function is gone; credit lines are built inside the payment's transaction (source check)", async () => {
  const journal = await import("../controllers/journal.controller.js");
  assert.equal(journal.runProcessBatchPayments, undefined);
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../services/batch.posting.v2.service.js", import.meta.url), "utf8");
  const tx = src.indexOf("const out = await withLedgerTransaction(async (session) => {");
  const build = src.indexOf("buildMemberReceiptCreditEntries(v.membershipNumber", tx);
  const fence = src.indexOf("await fenceAndPrior(session)", tx);
  assert.ok(tx > 0 && fence > tx && build > fence, "fence first, then the allocation, inside the transaction");
});
