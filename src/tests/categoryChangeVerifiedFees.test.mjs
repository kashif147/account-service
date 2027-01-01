// D8 (P1, owner 2027-01-02): a category change adjustment is posted only from VERIFIED fees (a catalogue price of
// exactly that category, or a no-fee category); never from the hard-coded default fee, and never with "General All
// Grades" substituted for a category missing from the event. The change is a durable job (kind "category_change"
// in the membership billing job store): it waits for a missing price (rechecked, alerted, no attempt used) instead of
// being dropped. Historical adjustments are not touched. Throwaway replica set, real listener and posting; fictional.
//
//   env -u RABBIT_URL -u RABBITMQ_URL -u MONGO_URI -u MONGODB_URI npm run test:node -- src/tests/categoryChangeVerifiedFees.test.mjs
import test, { after, beforeEach } from "node:test";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { models, stop } = await startLedgerDb("d8_member_invoice_pricing_test");
const { GL, MatBal } = models;
const { default: Product } = await import("../models/product.model.js");
const { default: Pricing } = await import("../models/pricing.model.js");
const { default: MemberInvoiceJob } = await import("../models/memberInvoiceJob.model.js");
const { ensureTenantChartOfAccounts } = await import("../services/coaProvisioning.service.js");
const listener = await import("../handlers/application.approval.listener.js");
const { handleSubscriptionCategoryChanged } = await import("../rabbitMQ/listeners/subscription.category.change.listener.js");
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
function change(previousMembershipCategory, membershipCategory, { tenantId = TENANT } = {}) {
  seq += 1;
  return {
    eventId: `evt-d8-${seq}`,
    tenantId,
    data: {
      subscriptionId: `sub-d8-${seq}`,
      memberId: `M-D8-${seq}`,
      profileId: `prof-d8-${seq}`,
      adjustmentKey: `adj-${seq}`,
      previousMembershipCategory,
      membershipCategory,
      previousStartDate: "2027-01-01",
      subscriptionStartDate: "2027-06-01",
    },
  };
}
const docNoOf = (ev) => `CAT-${ev.data.subscriptionId}-${ev.data.adjustmentKey}-CATNET`;
const journals = (ev) => GL.find({ tenantId: TENANT, docNo: docNoOf(ev) }).lean();
const jobOf = (ev) => MemberInvoiceJob.findOne({ tenantId: TENANT, invoiceKey: `CATCHG-${ev.data.subscriptionId}-${ev.data.adjustmentKey}` }).lean();
const sweepAfter = (d, ms) => { d._advance(ms); return svc.runDueMemberInvoiceJobs({}, d); };
async function addProduct(id, name, price) {
  await Product.collection.insertOne({ _id: id, tenantId: TENANT, code: id.toUpperCase(), name, isDeleted: false, isActive: true });
  await Pricing.collection.insertOne({ tenantId: TENANT, productId: id, price, isDeleted: false, isActive: true, effectiveFrom: new Date("2020-01-01"), effectiveTo: null });
}
const amounts = (j) => j.entries.map((e) => [e.accountCode, e.dc, e.amount]).sort();

beforeEach(async () => {
  await GL.deleteMany({ tenantId: TENANT });
  await MatBal.deleteMany({ tenantId: TENANT });
  await MemberInvoiceJob.deleteMany({});
  await Product.collection.deleteMany({});
  await Pricing.collection.deleteMany({});
  await ensureTenantChartOfAccounts(TENANT);
});

test("both catalogue prices: one adjustment journal; a redelivery posts nothing more", async () => {
  await addProduct("gag", "General All Grades", PRICE);
  await addProduct("asc", "Associate", 30100);
  const ev = change("General All Grades", "Associate");
  const d = deps();
  await handleSubscriptionCategoryChanged(ev, d);
  const j = await journals(ev);
  assert.equal(j.length, 1);
  const job = await jobOf(ev);
  assert.equal(job.status, "completed");
  assert.equal(job.kind, "category_change");
  assert.equal(job.outcome.result, "posted");
  const before = amounts(j[0]);
  await handleSubscriptionCategoryChanged(ev, d);
  const again = await journals(ev);
  assert.equal(again.length, 1);
  assert.deepEqual(amounts(again[0]), before);
  assert.ok(!before.some(([, , amt]) => amt === DEFAULT_FEE), "no default-fee amount");
});

test("the new category has no catalogue price -> no adjustment (no default fee); waits, no attempt used, alerted; posted from the catalogue price once it exists", async () => {
  await addProduct("gag", "General All Grades", PRICE);
  const ev = change("General All Grades", "Associate");
  const d = deps();
  await handleSubscriptionCategoryChanged(ev, d);
  for (let h = 0; h < 3; h += 1) await sweepAfter(d, HOUR);
  assert.equal((await journals(ev)).length, 0);
  let job = await jobOf(ev);
  assert.equal(job.status, "pending");
  assert.equal(job.attempts, 0);
  assert.match(job.lastError, /new membership category "Associate"/);
  assert.equal(d._alerts.filter((a) => a === "MEMBER_INVOICE_PRICING_MISSING").length, 1);
  await addProduct("asc", "Associate", 30100);
  await sweepAfter(d, HOUR);
  assert.equal((await journals(ev)).length, 1);
  job = await jobOf(ev);
  assert.equal(job.status, "completed");
});

test("the previous category has no catalogue price -> no adjustment; waits", async () => {
  await addProduct("asc", "Associate", 30100);
  const ev = change("General All Grades", "Associate");
  await handleSubscriptionCategoryChanged(ev, deps());
  assert.equal((await journals(ev)).length, 0);
  assert.match((await jobOf(ev)).lastError, /previous membership category "General All Grades"/);
});

test("a partial product match ('Retired Associate' for Associate) is not the Associate price -> waits", async () => {
  await addProduct("gag", "General All Grades", PRICE);
  await addProduct("ret", "Retired Associate", 1000);
  const ev = change("General All Grades", "Associate");
  await handleSubscriptionCategoryChanged(ev, deps());
  assert.equal((await journals(ev)).length, 0);
  assert.match((await jobOf(ev)).lastError, /product match: not_exact/);
});

test("a category missing from the event is not replaced by 'General All Grades': frozen for finance review, nothing posted", async () => {
  await addProduct("gag", "General All Grades", PRICE);
  await addProduct("asc", "Associate", 30100);
  for (const ev of [change(null, "Associate"), change("Associate", "  ")]) {
    const d = deps();
    await handleSubscriptionCategoryChanged(ev, d);
    assert.equal((await journals(ev)).length, 0);
    const job = await jobOf(ev);
    assert.equal(job.status, "review");
    assert.match(job.lastError, /without the (previous|new) membership category/);
  }
});

test("unchanged: a no-fee category is a verified fee (Honorary -> General All Grades posts; Honorary -> Honorary posts nothing)", async () => {
  await addProduct("gag", "General All Grades", PRICE);
  const up = change("Honorary", "General All Grades");
  await handleSubscriptionCategoryChanged(up, deps());
  assert.equal((await journals(up)).length, 1);
  const same = change("Honorary", "Honorary");
  await handleSubscriptionCategoryChanged(same, deps());
  assert.equal((await journals(same)).length, 0);
  const job = await jobOf(same);
  assert.equal(job.status, "completed");
  assert.equal(job.outcome.result, "no_amount");
});

test("not corrected: an adjustment already posted (e.g. from a default fee) stays; the job completes without posting again", async () => {
  await addProduct("gag", "General All Grades", PRICE);
  await addProduct("asc", "Associate", 30100);
  const ev = change("General All Grades", "Associate");
  await GL.collection.insertOne({ tenantId: TENANT, docNo: docNoOf(ev), docType: "Adjustment", memberId: ev.data.memberId, date: new Date("2027-06-01"), entries: [{ accountCode: "1200", dc: "D", amount: 11111 }, { accountCode: "4900", dc: "C", amount: 11111 }] });
  await handleSubscriptionCategoryChanged(ev, deps());
  const j = await journals(ev);
  assert.equal(j.length, 1);
  assert.deepEqual(amounts(j[0]), [["1200", "D", 11111], ["4900", "C", 11111]]);
  assert.equal((await jobOf(ev)).status, "completed");
});
