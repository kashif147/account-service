// D10 (P1, owner 2027-01-02): membership invoice income is credited only to the category's own income account.
// Before, an unmapped category (or a mapped code missing from the tenant's chart) was credited to 4000, which is
// General All Grades income, not an unallocated account, so income went to the wrong category (shown offline:
// Postgraduate Students -> 4000 although the chart has 4020). Now Postgraduate Students -> 4020, and an unmapped or
// not-in-chart category waits like a missing price (D7): finance alerted, no attempt used. Historical postings are not
// touched. Throwaway replica set, real handler and posting; fictional data.
//
//   env -u RABBIT_URL -u RABBITMQ_URL -u MONGO_URI -u MONGODB_URI npm run test:node -- src/tests/memberInvoiceIncomeAccount.test.mjs
import test, { after, beforeEach } from "node:test";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { models, stop } = await startLedgerDb("d10_member_invoice_pricing_test");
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

const credited = (inv) => inv.entries.filter((e) => e.dc === "C").map((e) => [e.accountCode, e.amount]);

test("D10: Postgraduate Students income goes to 4020 (its own account), not 4000", async () => {
  await addProduct("pg", "Postgraduate Students", { price: 15000 });
  const ev = event("Postgraduate Students");
  await listener.handleMemberCreated(ev, deps());
  const inv = await invoices(ev);
  assert.equal(inv.length, 1);
  assert.deepEqual(credited(inv[0]), [["4020", 15000]]);
});

test("unchanged: mapped categories keep their own accounts (General All Grades 4000, Associate 4070)", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  await addProduct("asc", "Associate", { price: 30100 });
  const a = event("General All Grades");
  const b = event("Associate");
  await listener.handleMemberCreated(a, deps());
  await listener.handleMemberCreated(b, deps());
  assert.deepEqual(credited((await invoices(a))[0]), [["4000", PRICE]]);
  assert.deepEqual(credited((await invoices(b))[0]), [["4070", 30100]]);
});

test("D10: an unmapped category with a catalogue price -> no invoice to 4000; waits (no attempt used), finance alerted once", async () => {
  await addProduct("ovs", "Overseas members (fictional)", { price: 20000 });
  const ev = event("Overseas members (fictional)");
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  for (let h = 0; h < 5; h += 1) await sweepAfter(d, HOUR);
  assert.equal((await invoices(ev)).length, 0);
  const job = await jobOf(ev);
  assert.equal(job.status, "pending");
  assert.equal(job.attempts, 0);
  assert.match(job.lastError, /no income account .*\(unmapped\)/);
  assert.equal(d._alerts.filter((x) => x === "MEMBER_INVOICE_INCOME_ACCOUNT_MISSING").length, 1);
});

test("D10: a mapped account missing from the tenant's chart (4070 removed) -> no invoice to 4000; waits; posts to 4070 once the chart has it", async () => {
  const { default: CoA } = await import("../models/coa.model.js");
  const row = await CoA.findOne({ tenantId: TENANT, code: "4070" }).lean();
  await CoA.deleteOne({ tenantId: TENANT, code: "4070" });
  await addProduct("asc", "Associate", { price: 30100 });
  const ev = event("Associate");
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  assert.equal((await invoices(ev)).length, 0);
  assert.match((await jobOf(ev)).lastError, /not_in_chart/);
  await CoA.collection.insertOne(row);
  await sweepAfter(d, HOUR);
  const inv = await invoices(ev);
  assert.equal(inv.length, 1);
  assert.deepEqual(credited(inv[0]), [["4070", 30100]]);
  await listener.handleMemberCreated(ev, d);
  assert.equal((await invoices(ev)).length, 1, "redelivery adds nothing");
});

test("unchanged: a no-fee category posts nothing and does not wait for an income account", async () => {
  const ev = event("Honorary");
  await listener.handleMemberCreated(ev, deps());
  assert.equal((await invoices(ev)).length, 0);
  assert.equal((await jobOf(ev)).status, "completed");
});

test("not corrected: an invoice already posted to 4000 for an unmapped category stays as it is", async () => {
  await addProduct("ovs", "Overseas members (fictional)", { price: 20000 });
  const ev = event("Overseas members (fictional)");
  // written as the pre-fix resolver posted it (the docNo the handler looks up)
  await GL.collection.insertOne({ tenantId: TENANT, docNo: `INV-2027-${ev.data.applicationId}`, docType: "Invoice", memberId: ev.data.memberId, date: new Date("2027-01-01"), entries: [{ accountCode: "1200", dc: "D", amount: 20000 }, { accountCode: "4000", dc: "C", amount: 20000 }] });
  await listener.handleMemberCreated(ev, deps());
  const inv = await invoices(ev);
  assert.equal(inv.length, 1);
  assert.deepEqual(credited(inv[0]), [["4000", 20000]]);
  assert.equal((await jobOf(ev)).outcome.result, "already_invoiced");
});
