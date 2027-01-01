// D7 (P1 financial release blocker, owner 2027-01-02): missing catalogue pricing must not silently produce an invoice
// for an arbitrary amount. Before, getMembershipPricing's hard-coded default (EUR 500.00 for most categories) was
// invoiced with only a warning. Now the membership invoice job waits for pricing: nothing is posted, finance is
// alerted (MEMBER_INVOICE_PRICING_MISSING), the job is rechecked every hour without using up a recovery attempt and
// never frozen for it; once the price exists the next recheck posts the invoice at the catalogue price, under the docNo
// and dates stored at intake. Historical invoices are not touched. Throwaway replica set, the real handler and posting
// path, fictional data only.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { models, stop } = await startLedgerDb("member_invoice_pricing_test");
const { GL, MatBal } = models;
const { default: Product } = await import("../models/product.model.js");
const { default: Pricing } = await import("../models/pricing.model.js");
const { default: MemberInvoiceJob } = await import("../models/memberInvoiceJob.model.js");
const { ensureTenantChartOfAccounts } = await import("../services/coaProvisioning.service.js");
const listener = await import("../handlers/application.approval.listener.js");
const svc = await import("../services/memberInvoiceJob.service.js");
after(stop);

const PRICE = 32600; // cents, fictional catalogue price
const DEFAULT_FEE = 50000; // the hard-coded fallback that must never be invoiced
const HOUR = 3600e3;
const quiet = { info() {}, warn() {}, debug() {}, error() {} };

function deps(over = {}) {
  let t = new Date(over.start || "2027-03-10T09:00:00Z").getTime();
  const alerts = [];
  const logger = { ...quiet, error: (o) => { if (o?.alert) alerts.push(o.alert); }, warn: (o) => { if (o?.alert) alerts.push(o.alert); } };
  const d = { ...listener.defaultMemberInvoiceDeps, logger, now: () => new Date(t), sleep: async () => {}, afterInvoice: async () => {}, ...over };
  delete d.start;
  d._advance = (ms) => { t += ms; };
  d._alerts = alerts;
  return d;
}
let seq = 0;
function event(category, { startDate = "2027-01-01", tenantId = TENANT } = {}) {
  seq += 1;
  return {
    eventId: `evt-d7-${seq}`,
    tenantId,
    data: {
      applicationId: `app-d7-${seq}`,
      memberId: `M-D7-${seq}`,
      subscriptionId: `sub-d7-${seq}`,
      profileId: `prof-d7-${seq}`,
      effective: { subscriptionDetails: { membershipCategory: category } },
      subscriptionAttributes: { startDate },
    },
  };
}
const invoices = (ev) => GL.find({ tenantId: TENANT, docType: "Invoice", docNo: { $regex: `-${ev.data.applicationId}$` } }).lean();
const jobOf = (ev) => MemberInvoiceJob.findOne({ tenantId: TENANT, invoiceKey: ev.data.applicationId }).lean();
const sweepAfter = (d, ms) => { d._advance(ms); return svc.runDueMemberInvoiceJobs({}, d); };
const invoicedCents = (inv) => inv.entries.filter((e) => e.dc === "D").reduce((s, e) => s + e.amount, 0);
async function addProduct(id, name, price, { tenantId = TENANT, from = "2020-01-01", to = null } = {}) {
  if (!(await Product.collection.findOne({ _id: id }))) await Product.collection.insertOne({ _id: id, tenantId, code: id.toUpperCase(), name, isDeleted: false, isActive: true });
  if (price !== undefined) await Pricing.collection.insertOne({ tenantId, productId: id, ...price, isDeleted: false, isActive: true, effectiveFrom: new Date(from), effectiveTo: to ? new Date(to) : null });
}

beforeEach(async () => {
  await GL.deleteMany({ tenantId: TENANT });
  await MatBal.deleteMany({ tenantId: TENANT });
  await MemberInvoiceJob.deleteMany({});
  await Product.collection.deleteMany({});
  await Pricing.collection.deleteMany({});
  await ensureTenantChartOfAccounts(TENANT);
});

test("D7: no product for the category -> no invoice (never the EUR 500.00 default); alerted; the job waits, no attempt used", async () => {
  const ev = event("General All Grades");
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  assert.equal((await invoices(ev)).length, 0);
  const job = await jobOf(ev);
  assert.equal(job.status, "pending");
  assert.equal(job.attempts, 0, "a missing price does not use up a recovery attempt");
  assert.ok(job.awaitingPricingSince);
  assert.equal(job.nextAttemptAt.getTime() - d.now().getTime(), svc.MEMBER_INVOICE_PRICING_RECHECK_MS);
  assert.ok(d._alerts.includes("MEMBER_INVOICE_PRICING_MISSING"));
  assert.equal(await GL.countDocuments({ tenantId: TENANT, "entries.amount": DEFAULT_FEE }), 0);
});

test("D7: the product exists but has no price row for the start date -> no invoice, waiting", async () => {
  await addProduct("gag", "General All Grades"); // no pricing row
  const ev = event("General All Grades");
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  assert.equal((await invoices(ev)).length, 0);
  assert.equal((await jobOf(ev)).status, "pending");
  assert.ok((await jobOf(ev)).awaitingPricingSince);
});

test("D7: a price row without any price value -> no invoice, waiting", async () => {
  await addProduct("gag", "General All Grades", { price: null });
  const ev = event("General All Grades");
  await listener.handleMemberCreated(ev, deps());
  assert.equal((await invoices(ev)).length, 0);
  assert.ok((await jobOf(ev)).awaitingPricingSince);
});

test("D7: finance establishes the price later -> the next recheck posts ONE invoice at the catalogue price, under the docNo stored at intake", async () => {
  const ev = event("General All Grades");
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  const stored = await jobOf(ev);
  await sweepAfter(d, 30 * 60e3);
  assert.equal((await invoices(ev)).length, 0, "not before its recheck time, and still no price");
  await addProduct("gag", "General All Grades", { price: PRICE });
  await sweepAfter(d, 31 * 60e3);
  const inv = await invoices(ev);
  assert.equal(inv.length, 1);
  assert.equal(inv[0].docNo, stored.docNo);
  assert.equal(invoicedCents(inv[0]), PRICE);
  const job = await jobOf(ev);
  assert.equal(job.status, "completed");
  assert.equal(job.awaitingPricingSince, null);
  assert.equal(job.attempts, 1);
  await listener.handleMemberCreated(ev, d); // a redelivery afterwards
  assert.equal((await invoices(ev)).length, 1);
});

test("D7: the price stays missing for 3 days -> rechecked hourly, never frozen, no attempt used, never posted; finance alerted once a day, not at every recheck", async () => {
  const ev = event("General All Grades");
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  for (let h = 0; h < 72; h++) await sweepAfter(d, HOUR);
  const job = await jobOf(ev);
  assert.equal(job.status, "pending");
  assert.equal(job.attempts, 0);
  assert.equal(job.frozenCode ?? null, null);
  assert.equal((await invoices(ev)).length, 0);
  // at the first detection, then at 24 h, 48 h and 72 h: 4 alerts for 73 checks
  assert.equal(d._alerts.filter((a) => a === "MEMBER_INVOICE_PRICING_MISSING").length, 4);
  assert.equal(job.history.filter((h) => h.outcome === "awaiting_pricing").length, 1, "one history entry for the wait, not one per recheck");
});

test("D7: after the price is established, an ordinary failure still follows the recovery schedule (attempts counted from then)", async () => {
  const ev = event("General All Grades");
  let fail = false;
  const d = deps({ work: async (job) => { if (fail) throw Object.assign(new Error("ledger unavailable (fictional)"), { status: 503 }); return listener.postMembershipInvoiceForJob(job); } });
  await listener.handleMemberCreated(ev, d);
  await sweepAfter(d, HOUR);
  await addProduct("gag", "General All Grades", { price: PRICE });
  fail = true;
  await sweepAfter(d, HOUR);
  let job = await jobOf(ev);
  assert.equal(job.attempts, 1);
  assert.equal(job.status, "pending");
  fail = false;
  await sweepAfter(d, svc.MEMBER_INVOICE_RETRY_DELAYS_MS[0]);
  job = await jobOf(ev);
  assert.equal(job.status, "completed");
  assert.equal((await invoices(ev)).length, 1);
});

test("unchanged: a no-fee category completes without an invoice; a catalogue price of 0 is no fee", async () => {
  const student = event("Undergraduate Student");
  await listener.handleMemberCreated(student, deps());
  assert.equal((await jobOf(student)).status, "completed");
  assert.equal((await jobOf(student)).outcome.result, "no_fee");
  await addProduct("ret", "Retired Associate", { price: 0 });
  const zero = event("Retired Associate");
  await listener.handleMemberCreated(zero, deps());
  assert.equal((await jobOf(zero)).outcome.result, "no_fee");
  assert.equal((await invoices(zero)).length, 0);
});

test("unchanged: a catalogue price -> invoiced at once at that price", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  const ev = event("General All Grades");
  await listener.handleMemberCreated(ev, deps());
  const inv = await invoices(ev);
  assert.equal(inv.length, 1);
  assert.equal(invoicedCents(inv[0]), PRICE);
});

test("not corrected: an invoice already posted at the default fee before this change stays as it is", async () => {
  const ev = event("General All Grades");
  const docNo = `INV-2026-${ev.data.applicationId}`;
  await GL.collection.insertOne({ tenantId: TENANT, docType: "Invoice", docNo, date: new Date("2026-06-01"), entries: [{ accountCode: "1400", dc: "D", amount: DEFAULT_FEE, memberId: ev.data.memberId }, { accountCode: "4000", dc: "C", amount: DEFAULT_FEE }] });
  await listener.handleMemberCreated(ev, deps());
  const all = await GL.find({ tenantId: TENANT, docType: "Invoice" }).lean();
  assert.equal(all.length, 1);
  assert.equal(invoicedCents(all[0]), DEFAULT_FEE, "the historical record is left for finance");
  assert.equal((await jobOf(ev)).outcome.result, "already_invoiced");
});

// ---------------------------------------------------------------- owner 2027-01-02: the catalogue price is the RIGHT one

test("category: 'Associate' is priced from the Associate product, never from 'Retired Associate' (both insertion orders)", async () => {
  for (const order of [["ret", "asc"], ["asc", "ret"]]) {
    await Product.collection.deleteMany({});
    await Pricing.collection.deleteMany({});
    const rows = { ret: ["ret", "Retired Associate", 1000], asc: ["asc", "Associate", 9000] };
    for (const k of order) await addProduct(rows[k][0], rows[k][1], { price: rows[k][2] });
    const a = event("Associate");
    const r = event("Retired Associate");
    await listener.handleMemberCreated(a, deps());
    await listener.handleMemberCreated(r, deps());
    assert.equal(invoicedCents((await invoices(a))[0]), 9000, `order ${order}`);
    assert.equal(invoicedCents((await invoices(r))[0]), 1000, `order ${order}`);
  }
});

test("category: only a partial match exists ('Retired Associate' for an Associate member) -> no invoice, waiting (not_exact)", async () => {
  await addProduct("ret", "Retired Associate", { price: 1000 });
  const ev = event("Associate");
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  assert.equal((await invoices(ev)).length, 0);
  assert.match((await jobOf(ev)).lastError, /product match: not_exact/);
});

test("category: two products match exactly (ambiguous) -> no invoice, waiting", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  await addProduct("gag2", "general all grades", { price: 99900 });
  const ev = event("General All Grades");
  await listener.handleMemberCreated(ev, deps());
  assert.equal((await invoices(ev)).length, 0);
  assert.match((await jobOf(ev)).lastError, /product match: ambiguous/);
});

test("category: a code match is exact (product code = category, case-insensitive)", async () => {
  await Product.collection.insertOne({ _id: "c1", tenantId: TENANT, code: "LECTURING", name: "Lecturers (all)", isDeleted: false, isActive: true });
  await Pricing.collection.insertOne({ tenantId: TENANT, productId: "c1", price: 21000, isDeleted: false, isActive: true, effectiveFrom: new Date("2020-01-01"), effectiveTo: null });
  const ev = event("Lecturing");
  await listener.handleMemberCreated(ev, deps());
  assert.equal(invoicedCents((await invoices(ev))[0]), 21000);
});

test("tenant: a price that exists only in another tenant is not used; this tenant's own price is", async () => {
  await addProduct("b-gag", "General All Grades", { price: 77700 }, { tenantId: "tenant-b-fictional" });
  const ev = event("General All Grades");
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  assert.equal((await invoices(ev)).length, 0, "tenant B's price never invoices a tenant A member");
  await addProduct("a-gag", "General All Grades", { price: PRICE });
  await sweepAfter(d, HOUR);
  assert.equal(invoicedCents((await invoices(ev))[0]), PRICE);
});

test("billing period: the price in effect on the membership start date (2026 vs 2027 rows)", async () => {
  await addProduct("gag", "General All Grades", { price: 30000 }, { from: "2026-01-01", to: "2026-12-31" });
  await addProduct("gag", "General All Grades", { price: PRICE }, { from: "2027-01-01" });
  const y26 = event("General All Grades", { startDate: "2026-06-01" });
  const y27 = event("General All Grades", { startDate: "2027-02-01" });
  await listener.handleMemberCreated(y26, deps({ start: "2026-06-10T09:00:00Z" }));
  await listener.handleMemberCreated(y27, deps());
  assert.equal(invoicedCents((await invoices(y26))[0]), 30000);
  assert.equal(invoicedCents((await invoices(y27))[0]), PRICE);
});

test("a later catalogue change does not alter an invoice already posted (price changed, a new period added, the message redelivered)", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  const ev = event("General All Grades");
  await listener.handleMemberCreated(ev, deps());
  await Pricing.collection.updateMany({ productId: "gag" }, { $set: { price: 40000 } });
  await addProduct("gag", "General All Grades", { price: 45000 }, { from: "2027-01-01" });
  await listener.handleMemberCreated(ev, deps());
  const inv = await invoices(ev);
  assert.equal(inv.length, 1);
  assert.equal(invoicedCents(inv[0]), PRICE);
});

// The fallback table lists Student as 0, but `defaultFees[name] || 50000` turns that 0 into EUR 500, so today the
// fallback never yields 0; the handler's zero check (no fee only for a no-fee category or a catalogue 0) keeps a
// fallback 0 from ever meaning "no fee" should that change.
test("zero vs missing: a category with no catalogue entry ('Student', not a no-fee category) waits as a missing price; a catalogue price of 0 is no fee", async () => {
  const ev = event("Student");
  await listener.handleMemberCreated(ev, deps());
  const job = await jobOf(ev);
  assert.equal(job.status, "pending");
  assert.ok(job.awaitingPricingSince);
  assert.equal((await invoices(ev)).length, 0);
  await addProduct("stu", "Student", { price: 0 });
  const priced = event("Student");
  await listener.handleMemberCreated(priced, deps());
  assert.equal((await jobOf(priced)).outcome.result, "no_fee", "a catalogue price of 0 is no fee");
});
