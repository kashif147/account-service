// D3 (P1, owner 2026-12-31): a membership invoice and its pro-rata adjustment are posted in ONE ledger
// transaction. Before, they were two: a failure or crash between them left the invoice without its pro-rata
// credit, and the subscription consumer's redelivery found the invoice and stopped, so the member was
// overcharged for good. Throwaway replica set, real posting path, fictional data only.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { mongoose, models, stop } = await startLedgerDb("invoice_prorata_atomic_test");
const { GL, CoA, MatBal } = models;
const { invoice } = await import("../controllers/journal.controller.js");
const { ensureTenantChartOfAccounts } = await import("../services/coaProvisioning.service.js");
after(stop);

let seq = 0;
beforeEach(async () => {
  await GL.deleteMany({ tenantId: TENANT });
  await MatBal.deleteMany({ tenantId: TENANT });
  await ensureTenantChartOfAccounts(TENANT);
});

const ANNUAL = 36500; // EUR 365.00: one cent a day keeps the arithmetic readable
function body({ joinDate = "2027-07-01" } = {}) {
  seq += 1;
  return {
    date: "2027-07-02",
    docNo: `INV-2027-fictional-app-${seq}`,
    memberId: `M-FICT-${seq}`,
    annualFee: ANNUAL,
    incomeCode: "4000",
    categoryName: "Fictional Grade",
    periodBucket: "current",
    joinDate,
  };
}
// the same request shape the subscription consumer (handlers/application.approval.listener.js) passes
async function callInvoice(b) {
  let created = null;
  let error = null;
  await invoice({ tenantId: TENANT, ctx: { tenantId: TENANT }, body: b }, { created: (d) => { created = d; } }, (e) => { error = e; });
  return { created, error };
}
const entriesOf = (b) => GL.find({ tenantId: TENANT, docNo: { $in: [b.docNo, `${b.docNo}-PRORATA`] } }).lean();
const arBalance = async (memberId) => {
  const rows = await MatBal.find({ tenantId: TENANT, memberId, accountCode: "1400" }).lean();
  return rows.reduce((s, r) => s + (r.balance ?? r.amount ?? 0), 0);
};

test("a mid-year invoice posts the invoice and its pro-rata adjustment, both committed", async () => {
  const b = body();
  const { created, error } = await callInvoice(b);
  assert.equal(error, null, error?.message);
  assert.equal(created.length, 2);
  const docs = (await entriesOf(b)).map((e) => e.docNo).sort();
  assert.deepEqual(docs, [b.docNo, `${b.docNo}-PRORATA`]);
  const adj = (await entriesOf(b)).find((e) => e.docNo.endsWith("-PRORATA"));
  assert.ok(adj.entries.every((l) => l.amount > 0 && l.amount < ANNUAL));
});

test("a failure in the pro-rata posting leaves NEITHER entry (before: the invoice alone was committed)", async () => {
  const b = body();
  // a real posting refusal after the invoice was written in the transaction: the adjustment account is missing
  await CoA.deleteOne({ tenantId: TENANT, code: "4900" });
  const { created, error } = await callInvoice(b);
  assert.ok(error, "the invoice request failed");
  assert.equal(created, null);
  assert.equal((await entriesOf(b)).length, 0, "the invoice was rolled back with its adjustment");
  assert.equal(await GL.countDocuments({ tenantId: TENANT }), 0);
  // the retry (the consumer's redelivery finds no invoice and posts again) posts both, once
  await ensureTenantChartOfAccounts(TENANT);
  const retry = await callInvoice(b);
  assert.equal(retry.error, null, retry.error?.message);
  assert.equal((await entriesOf(b)).length, 2);
});

test("a crash-like error while writing the adjustment (after the invoice's write) leaves neither entry", async () => {
  const b = body();
  const realCreate = GL.create;
  let calls = 0;
  GL.create = async function (...a) {
    calls += 1;
    if (calls === 2) throw new Error("connection reset (fictional)");
    return realCreate.apply(this, a);
  };
  try {
    const { error } = await callInvoice(b);
    assert.match(error?.message || "", /connection reset/);
  } finally {
    GL.create = realCreate;
  }
  assert.equal(calls, 2, "control: the invoice's write ran before the failure");
  assert.equal((await entriesOf(b)).length, 0);
  assert.equal(await MatBal.countDocuments({ tenantId: TENANT }), 0, "no roll-up either");
});

test("the same invoice posted again (redelivery) adds nothing: each entry once", async () => {
  const b = body();
  await callInvoice(b);
  const again = await callInvoice(b);
  assert.equal(again.error, null, again.error?.message);
  assert.equal(again.created.length, 2);
  assert.equal((await entriesOf(b)).length, 2);
});

test("concurrent copies of one invoice: each entry once", async () => {
  const b = body();
  const rs = await Promise.all([1, 2, 3].map(() => callInvoice(b)));
  assert.ok(rs.some((r) => !r.error), JSON.stringify(rs.map((r) => r.error?.message)));
  const e = await entriesOf(b);
  assert.equal(e.length, 2);
  assert.equal(new Set(e.map((x) => x.docNo)).size, 2);
});

test("an uncertain commit that did commit: both entries are read back, nothing posted twice", async () => {
  const b = body();
  const realStart = mongoose.startSession.bind(mongoose);
  mongoose.startSession = async (...a) => {
    const s = await realStart(...a);
    const realWT = s.withTransaction.bind(s);
    s.withTransaction = async (...w) => {
      await realWT(...w);
      const err = new Error("commit outcome unknown (fictional)");
      err.errorLabels = ["UnknownTransactionCommitResult"];
      throw err;
    };
    return s;
  };
  let r;
  try {
    r = await callInvoice(b);
  } finally {
    mongoose.startSession = realStart;
  }
  assert.equal(r.error, null, r.error?.message);
  assert.deepEqual(r.created.map((x) => x.docNo).sort(), [b.docNo, `${b.docNo}-PRORATA`]);
  assert.equal((await entriesOf(b)).length, 2);
});

test("an uncertain commit that did NOT commit: the request fails (never reported as posted), nothing written", async () => {
  const b = body();
  const realStart = mongoose.startSession.bind(mongoose);
  mongoose.startSession = async (...a) => {
    const s = await realStart(...a);
    s.withTransaction = async () => {
      const err = new Error("commit outcome unknown (fictional)");
      err.errorLabels = ["UnknownTransactionCommitResult"];
      throw err;
    };
    return s;
  };
  let r;
  try {
    r = await callInvoice(b);
  } finally {
    mongoose.startSession = realStart;
  }
  assert.match(r.error?.message || "", /commit outcome unknown/);
  assert.equal(r.created, null);
  assert.equal((await entriesOf(b)).length, 0);
});

test("a join on the first day of the year has no adjustment: the invoice alone", async () => {
  const b = body({ joinDate: "2027-01-01" });
  const { created, error } = await callInvoice(b);
  assert.equal(error, null, error?.message);
  assert.equal(created.length, 1);
  assert.deepEqual((await entriesOf(b)).map((e) => e.docNo), [b.docNo]);
});

test("historical: an invoice already missing its adjustment is left as it is by the subscription consumer (detection, not correction)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../handlers/application.approval.listener.js", import.meta.url), "utf8");
  // the consumer stops at an existing invoice; it never posts a missing adjustment by itself. Since D5 (2027-01-01)
  // this is the invoice job's work (postMembershipInvoiceForJob): the existing-invoice branch returns at once.
  const fn = src.indexOf("export async function postMembershipInvoiceForJob(");
  const found = src.indexOf("if (existingInvoice) {", fn);
  const returnAt = src.indexOf("return { result: \"already_invoiced\"", found);
  const branchEnd = src.indexOf("\n  }\n", returnAt);
  assert.ok(fn > 0 && found > fn && returnAt > found && branchEnd > returnAt);
  assert.doesNotMatch(src.slice(found, branchEnd), /invoice\(|postBalancedJournal|PRORATA/);
});
