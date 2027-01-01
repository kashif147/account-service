// D6 (P1, owner 2027-01-02): the application credit claim is a durable step of the membership invoice job, with its
// own idempotency key (CLAIM-<applicationId>). Before, a failed claim was logged and the message acknowledged: the
// member owed the invoice with no available credit. Throwaway replica set, real handler, claim and posting; fictional.
//
//   env -u RABBIT_URL -u RABBITMQ_URL -u MONGO_URI -u MONGODB_URI npm run test:node -- src/tests/memberInvoiceCreditClaim.test.mjs
import test, { after, beforeEach } from "node:test";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { models, stop } = await startLedgerDb("d6_member_invoice_pricing_test");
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

const { claimApplicationCredit } = await import("../controllers/journal.controller.js");
const claims = (ev) => GL.find({ tenantId: TENANT, docNo: `CLAIM-${ev.data.applicationId}` }).lean();
async function paidBeforeApproval(ev, amount = PRICE) {
  await GL.collection.insertOne({
    tenantId: TENANT, docNo: `RCPT-${ev.data.applicationId}`, docType: "Receipt", date: new Date("2027-01-05"),
    entries: [{ accountCode: "1220", dc: "D", amount }, { accountCode: "2020", dc: "C", amount, applicationId: ev.data.applicationId }],
  });
}
function failingClaims(n, err = () => Object.assign(new Error("connection reset while claiming (fictional)"), { name: "MongoNetworkError" })) {
  let left = n;
  return async (req, res, next) => (left-- > 0 ? next(err()) : claimApplicationCredit(req, res, next));
}
const withClaim = (claim, over = {}) => deps({ work: (job) => listener.postMembershipInvoiceAndClaimForJob(job, { claim }), ...over });

test("paid before approval: the invoice and the credit claim are both posted, once; a redelivery adds neither", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  const ev = event("General All Grades");
  await paidBeforeApproval(ev);
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  assert.equal((await invoices(ev)).length, 1);
  const c = await claims(ev);
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].entries.map((e) => [e.accountCode, e.dc, e.amount]).sort(), [["2020", "C", PRICE], ["2020", "D", PRICE]]);
  const job = await jobOf(ev);
  assert.equal(job.status, "completed");
  assert.deepEqual([job.outcome.result, job.outcome.creditClaim.result, job.outcome.creditClaim.docNo], ["invoiced", "claimed", `CLAIM-${ev.data.applicationId}`]);
  await listener.handleMemberCreated(ev, d);
  assert.equal((await invoices(ev)).length, 1);
  assert.equal((await claims(ev)).length, 1);
});

test("D6: the claim fails once -> the job is NOT completed; retried on schedule; the claim posts on the retry; the invoice is never posted twice", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  const ev = event("General All Grades");
  await paidBeforeApproval(ev);
  const d = withClaim(failingClaims(1));
  await listener.handleMemberCreated(ev, d);
  assert.equal((await invoices(ev)).length, 1, "the invoice step completed");
  assert.equal((await claims(ev)).length, 0);
  let job = await jobOf(ev);
  assert.equal(job.status, "pending", "not acknowledged as done");
  assert.match(job.lastError, /application credit claim failed/);
  await sweepAfter(d, 61e3);
  assert.equal((await claims(ev)).length, 1);
  assert.equal((await invoices(ev)).length, 1, "the retry found its own invoice docNo: not posted again");
  job = await jobOf(ev);
  assert.deepEqual([job.status, job.outcome.result, job.outcome.creditClaim.result], ["completed", "already_invoiced", "claimed"]);
});

test("D6: the claim keeps failing -> frozen for finance review after the attempts; one invoice, no claim, nothing guessed", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  const ev = event("General All Grades");
  await paidBeforeApproval(ev);
  const d = withClaim(failingClaims(99));
  await listener.handleMemberCreated(ev, d);
  for (let i = 0; i < 10; i += 1) await sweepAfter(d, 3 * HOUR);
  const job = await jobOf(ev);
  assert.equal(job.status, "review");
  assert.equal(job.frozenCode, "MEMBER_INVOICE_RECOVERY_EXHAUSTED");
  assert.equal((await invoices(ev)).length, 1);
  assert.equal((await claims(ev)).length, 0);
});

test("D6: a 4xx claim refusal (invalid credit amount) freezes the job at once for review", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  const ev = event("General All Grades");
  await paidBeforeApproval(ev, 0);
  await listener.handleMemberCreated(ev, deps());
  const job = await jobOf(ev);
  assert.equal(job.status, "review");
  assert.equal(job.frozenCode, "MEMBER_INVOICE_REFUSED");
  assert.equal((await claims(ev)).length, 0);
});

test("no payment before approval: 'no credit' is a definitive success (completed, never retried)", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  const ev = event("General All Grades");
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  const job = await jobOf(ev);
  assert.deepEqual([job.status, job.outcome.creditClaim.result], ["completed", "none"]);
  const attempts = job.attempts;
  await sweepAfter(d, 3 * HOUR);
  assert.equal((await jobOf(ev)).attempts, attempts);
});

test("independent key: a claim already posted (CLAIM-<applicationId>) is not posted again; the job records already_claimed", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  const ev = event("General All Grades");
  await paidBeforeApproval(ev);
  await GL.collection.insertOne({ tenantId: TENANT, docNo: `CLAIM-${ev.data.applicationId}`, docType: "Claim", date: new Date("2027-01-06"), entries: [{ accountCode: "2020", dc: "D", amount: PRICE, applicationId: ev.data.applicationId }, { accountCode: "2020", dc: "C", amount: PRICE, memberId: ev.data.memberId }] });
  await listener.handleMemberCreated(ev, deps());
  assert.equal((await claims(ev)).length, 1);
  assert.equal((await jobOf(ev)).outcome.creditClaim.result, "already_claimed");
});

test("not applied to history: a job completed before this change is not picked up by the sweep (no claim added automatically)", async () => {
  await addProduct("gag", "General All Grades", { price: PRICE });
  const ev = event("General All Grades");
  await paidBeforeApproval(ev);
  await MemberInvoiceJob.collection.insertOne({ tenantId: TENANT, invoiceKey: ev.data.applicationId, kind: "membership_invoice", applicationId: ev.data.applicationId, memberId: ev.data.memberId, status: "completed", attempts: 1, postingDate: "2027-03-10", docNo: `INV-2027-${ev.data.applicationId}`, outcome: { result: "invoiced", docNo: `INV-2027-${ev.data.applicationId}` }, history: [] });
  const d = deps();
  for (let i = 0; i < 3; i += 1) await sweepAfter(d, 3 * HOUR);
  assert.equal((await claims(ev)).length, 0);
  assert.equal((await jobOf(ev)).outcome.creditClaim?.result ?? null, null);
});
