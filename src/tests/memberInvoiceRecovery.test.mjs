// D5 (P1 financial release blocker, owner 2027-01-01): a membership invoice that fails for a reason other than a
// duplicate must not be lost. Before, members.subscription.current.updated.v1 logged the failure and acknowledged the
// message: the invoice was never posted and nothing retried it. Now the invoice is a durable job stored before any
// effect (message acknowledged only once it is stored), retried on a stored schedule by the recovery sweep, frozen
// for finance review on a definitive refusal or when its attempts are used up, and posted at most once (the job's
// fixed docNo, the existing-invoice check, the unique {tenantId, docNo} index). Historical records are not corrected.
// Throwaway replica set, the real handler and the real invoice posting path, fictional data only.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { models, stop } = await startLedgerDb("member_invoice_recovery_test");
const { GL, MatBal } = models;
const { default: Product } = await import("../models/product.model.js");
const { default: Pricing } = await import("../models/pricing.model.js");
const { default: MemberInvoiceJob, ensureMemberInvoiceJobIndexes, MEMBER_INVOICE_JOB_INDEX } = await import("../models/memberInvoiceJob.model.js");
const { ensureTenantChartOfAccounts } = await import("../services/coaProvisioning.service.js");
const listener = await import("../handlers/application.approval.listener.js");
const svc = await import("../services/memberInvoiceJob.service.js");
after(stop);

const ANNUAL = 32600; // cents, fictional
const quiet = { info() {}, warn() {}, debug() {}, error() {} };

function clock(start = "2027-03-10T09:00:00Z") {
  let t = new Date(start).getTime();
  return { now: () => new Date(t), advance: (ms) => { t += ms; }, set: (iso) => { t = new Date(iso).getTime(); } };
}
function deps(over = {}) {
  const c = over.clock || clock();
  const alerts = [];
  const logger = { ...quiet, error: (o) => { if (o?.alert) alerts.push(o.alert); }, warn: (o) => { if (o?.alert) alerts.push(o.alert); } };
  const d = { ...listener.defaultMemberInvoiceDeps, logger, now: c.now, sleep: async () => {}, ...over };
  delete d.clock;
  d._clock = c;
  d._alerts = alerts;
  return d;
}
const transient = () => Object.assign(new Error("ledger transactions unavailable (fictional)"), { status: 503, code: "LEDGER_TRANSACTIONS_UNAVAILABLE" });
const refused = () => Object.assign(new Error("Unknown account (fictional)"), { status: 400 });

let seq = 0;
function event({ withMember = true, category = "General All Grades", startDate = "2027-01-01" } = {}) {
  seq += 1;
  const applicationId = `app-fict-${seq}`;
  return {
    eventId: `evt-fict-${seq}`,
    tenantId: TENANT,
    data: {
      applicationId,
      memberId: withMember ? `M-FICT-${seq}` : null,
      subscriptionId: `sub-fict-${seq}`,
      profileId: `prof-fict-${seq}`,
      effective: { subscriptionDetails: { membershipCategory: category } },
      subscriptionAttributes: { startDate },
    },
  };
}
const keyOf = (ev) => ev.data.applicationId;
const invoicesOf = (ev) => GL.countDocuments({ tenantId: TENANT, docType: "Invoice", docNo: { $regex: `^INV-\\d{4}-${keyOf(ev)}$` } });
const jobOf = (ev) => MemberInvoiceJob.findOne({ tenantId: TENANT, invoiceKey: keyOf(ev) }).lean();
async function sweepAfter(d, ms) {
  d._clock.advance(ms);
  return svc.runDueMemberInvoiceJobs({}, d);
}
/** deps.work failing `times` times (with the given error), then the real work */
function failingWork(times, make = transient) {
  let n = 0;
  return async (job) => {
    n += 1;
    if (n <= times) throw make();
    return listener.postMembershipInvoiceForJob(job);
  };
}

beforeEach(async () => {
  await GL.deleteMany({ tenantId: TENANT });
  await MatBal.deleteMany({ tenantId: TENANT });
  await MemberInvoiceJob.deleteMany({});
  await ensureTenantChartOfAccounts(TENANT);
  if (!(await Product.collection.findOne({ _id: "prod-fict-gag" }))) {
    await Product.collection.insertOne({ _id: "prod-fict-gag", tenantId: TENANT, code: "GAG", name: "General All Grades", isDeleted: false, isActive: true });
    await Pricing.collection.insertOne({ tenantId: TENANT, productId: "prod-fict-gag", price: ANNUAL, isDeleted: false, isActive: true, effectiveFrom: new Date("2020-01-01"), effectiveTo: null });
  }
});

// ---------------------------------------------------------------- the store

test("the job store's unique {tenantId, invoiceKey} index is created and confirmed", async () => {
  assert.equal(await ensureMemberInvoiceJobIndexes(), true);
  const idx = await MemberInvoiceJob.collection.indexes();
  assert.ok(idx.some((i) => i.name === MEMBER_INVOICE_JOB_INDEX && i.unique === true));
});

// ---------------------------------------------------------------- D5: failures are retried, never acknowledged away

test("D5: the ledger is unavailable at the first attempt -> no invoice yet, the job keeps it; the sweep posts it once", async () => {
  const ev = event();
  const d = deps({ work: failingWork(1) });
  await listener.handleMemberCreated(ev, d);
  assert.equal(await invoicesOf(ev), 0);
  let job = await jobOf(ev);
  assert.equal(job.status, "pending");
  assert.equal(job.attempts, 1);
  assert.match(job.lastError, /unavailable/);
  await sweepAfter(d, 30e3);
  assert.equal(await invoicesOf(ev), 0, "not before its retry time");
  await sweepAfter(d, 31e3);
  assert.equal(await invoicesOf(ev), 1);
  job = await jobOf(ev);
  assert.equal(job.status, "completed");
  assert.equal(job.outcome.result, "invoiced");
  assert.equal(job.outcome.docNo, job.docNo);
});

test("D5: a database error while pricing -> retried; the invoice is posted on the retry", async () => {
  const ev = event();
  // the first product lookup fails, whichever query pricing uses (D7: the invoice path uses find)
  const real = Product.findOne;
  const realFind = Product.find;
  let failed = false;
  const failOnce = (orig) => function (...a) {
    if (!failed) { failed = true; throw new Error("connection reset while pricing (fictional)"); }
    return orig.apply(this, a);
  };
  Product.findOne = failOnce(real);
  Product.find = failOnce(realFind);
  try {
    const d = deps();
    await listener.handleMemberCreated(ev, d);
    assert.equal(await invoicesOf(ev), 0);
    assert.equal((await jobOf(ev)).status, "pending");
    await sweepAfter(d, 61e3);
    assert.equal(await invoicesOf(ev), 1);
  } finally {
    Product.findOne = real;
    Product.find = realFind;
  }
});

test("D5: a definitive refusal (4xx) freezes the job for finance review at once, nothing posted; a later message adds no work", async () => {
  const ev = event();
  const d = deps({ work: failingWork(99, refused) });
  await listener.handleMemberCreated(ev, d);
  let job = await jobOf(ev);
  assert.equal(job.status, "review");
  assert.equal(job.frozenCode, "MEMBER_INVOICE_REFUSED");
  assert.ok(d._alerts.includes("MEMBER_INVOICE_REFUSED"));
  assert.equal(await invoicesOf(ev), 0);
  await sweepAfter(d, 24 * 3600e3);
  await listener.handleMemberCreated(ev, d);
  job = await jobOf(ev);
  assert.equal(job.status, "review", "never resumed automatically");
  assert.equal(job.attempts, 1);
  assert.ok(d._alerts.includes("MEMBER_INVOICE_REVIEW_PENDING"), "reported again, not silent");
  assert.equal(await invoicesOf(ev), 0);
});

test("D5: attempts used up -> frozen MEMBER_INVOICE_RECOVERY_EXHAUSTED (1 + 6 attempts within about 4 h); nothing posted", async () => {
  const ev = event();
  const d = deps({ work: failingWork(99) });
  const t0 = d._clock.now().getTime();
  await listener.handleMemberCreated(ev, d);
  for (const delay of svc.MEMBER_INVOICE_RETRY_DELAYS_MS) await sweepAfter(d, delay);
  const job = await jobOf(ev);
  assert.equal(job.status, "review");
  assert.equal(job.frozenCode, "MEMBER_INVOICE_RECOVERY_EXHAUSTED");
  assert.equal(job.attempts, svc.MEMBER_INVOICE_MAX_ATTEMPTS);
  assert.ok(d._clock.now().getTime() - t0 < 6 * 3600e3);
  assert.ok(d._alerts.includes("MEMBER_INVOICE_RECOVERY_EXHAUSTED"));
  assert.equal(await invoicesOf(ev), 0);
});

// ---------------------------------------------------------------- intake

test("intake: the job store is unavailable -> the handler keeps the message (does not return) until the job is stored", async () => {
  const ev = event();
  let checks = 0;
  const d = deps({ jobs: { ...svc.mongoMemberInvoiceJobStore, ensureReady: async () => (++checks > 2) } });
  await listener.handleMemberCreated(ev, d);
  assert.equal(checks, 3, "retried until stored");
  assert.ok(d._alerts.includes("MEMBER_INVOICE_INTAKE_RETRY"));
  assert.equal(await invoicesOf(ev), 1);
});

test("intake: job index unconfirmed with a bounded wait -> the handler throws (message not acknowledged: the broker redelivers), nothing posted", async () => {
  const ev = event();
  const d = deps({ intakeMaxWaitMs: 0, jobs: { ...svc.mongoMemberInvoiceJobStore, ensureReady: async () => false } });
  await assert.rejects(() => listener.handleMemberCreated(ev, d), /MEMBER_INVOICE_JOB_INDEX_UNCONFIRMED/);
  assert.equal(await invoicesOf(ev), 0);
  assert.equal(await jobOf(ev), null);
});

test("a message without a membership number (billing deferred by design) stores no job and posts nothing", async () => {
  const ev = event({ withMember: false });
  await listener.handleMemberCreated(ev, deps());
  assert.equal(await jobOf(ev), null);
  assert.equal(await invoicesOf(ev), 0);
});

// ---------------------------------------------------------------- idempotent posting

test("duplicate delivery: 4 concurrent copies -> one job, one invoice", async () => {
  const ev = event();
  const d = deps();
  await Promise.all([1, 2, 3, 4].map(() => listener.handleMemberCreated(ev, d)));
  assert.equal(await MemberInvoiceJob.countDocuments({ tenantId: TENANT, invoiceKey: keyOf(ev) }), 1);
  assert.equal(await invoicesOf(ev), 1);
});

test("redelivery after completion -> no work, no second invoice (also in a later year)", async () => {
  const ev = event();
  const d = deps();
  await listener.handleMemberCreated(ev, d);
  d._clock.set("2028-02-01T09:00:00Z");
  await listener.handleMemberCreated(ev, d);
  await svc.runDueMemberInvoiceJobs({}, d);
  assert.equal(await invoicesOf(ev), 1);
  assert.equal((await jobOf(ev)).attempts, 1);
});

test("year end: the first attempt fails on Dec 31, the retry runs on Jan 1 -> posted under the docNo fixed at intake (the earlier year), once", async () => {
  const ev = event({ startDate: "2027-12-01" });
  const c = clock("2027-12-31T23:59:30Z");
  const d = deps({ clock: c, work: failingWork(1) });
  await listener.handleMemberCreated(ev, d);
  const job0 = await jobOf(ev);
  assert.equal(job0.docNo, `INV-2027-${keyOf(ev)}`);
  assert.equal(job0.postingDate, "2027-12-31");
  await sweepAfter(d, 61e3); // now 2028-01-01
  assert.equal(d._clock.now().getUTCFullYear(), 2028);
  const inv = await GL.find({ tenantId: TENANT, docType: "Invoice", docNo: { $regex: `^INV-\\d{4}-${keyOf(ev)}$` } }).lean();
  assert.deepEqual(inv.map((e) => e.docNo), [`INV-2027-${keyOf(ev)}`]);
  // a redelivery in the new year adds nothing either
  await listener.handleMemberCreated(ev, d);
  assert.equal(await invoicesOf(ev), 1);
});

test("uncertain ledger outcome: the invoice commits but the call fails -> the retry finds it, no second invoice", async () => {
  const ev = event();
  let first = true;
  const d = deps({ work: async (job) => { const r = await listener.postMembershipInvoiceForJob(job); if (first) { first = false; throw new Error("socket closed after commit (fictional)"); } return r; } });
  await listener.handleMemberCreated(ev, d);
  assert.equal(await invoicesOf(ev), 1, "committed");
  assert.equal((await jobOf(ev)).status, "pending");
  await sweepAfter(d, 61e3);
  assert.equal(await invoicesOf(ev), 1);
  const job = await jobOf(ev);
  assert.equal(job.status, "completed");
  assert.equal(job.outcome.result, "already_invoiced");
});

test("a worker that died holding the claim: after the lease the sweep takes it over and posts once", async () => {
  const ev = event();
  const c = clock();
  const d = deps({ clock: c });
  const input = { ...ev.data };
  // the first process stored the job and claimed it, then died (nothing in memory survives)
  const job = await svc.mongoMemberInvoiceJobStore.accept({
    tenantId: TENANT, invoiceKey: keyOf(ev), now: c.now(),
    doc: { applicationId: input.applicationId, subscriptionId: input.subscriptionId, memberId: input.memberId, profileId: input.profileId, categoryName: "General All Grades", dateJoined: "2027-01-01", subscriptionDetails: {}, postingDate: "2027-03-10", docNo: `INV-2027-${keyOf(ev)}` },
  });
  await svc.mongoMemberInvoiceJobStore.claim({ jobId: job._id, tenantId: TENANT, now: c.now(), leaseMs: svc.MEMBER_INVOICE_JOB_LEASE_MS, claimId: "dead-worker" });
  assert.equal((await svc.runDueMemberInvoiceJobs({}, d)).ran, 0, "the lease holds");
  const r = await sweepAfter(d, svc.MEMBER_INVOICE_JOB_LEASE_MS + 1);
  assert.equal(r.ran, 1);
  assert.equal(await invoicesOf(ev), 1);
  const late = await svc.mongoMemberInvoiceJobStore.finish({ job: { ...job, claimId: "dead-worker" }, set: { status: "pending" }, history: { at: c.now(), attempt: 1, outcome: "retry" } });
  assert.equal(late, false, "the dead worker's late outcome is refused");
  assert.equal((await jobOf(ev)).status, "completed");
});

test("outcome write fails after the invoice is posted (last attempt) -> not frozen; the next attempt records it, no second invoice", async () => {
  const ev = event();
  let failFinish = true;
  const jobs = { ...svc.mongoMemberInvoiceJobStore, finish: async (a) => { if (failFinish && a.set.status === "completed") { failFinish = false; throw new Error("db blip (fictional)"); } return svc.mongoMemberInvoiceJobStore.finish(a); } };
  const d = deps({ jobs, maxAttempts: 1 });
  await listener.handleMemberCreated(ev, d);
  assert.equal(await invoicesOf(ev), 1);
  let job = await jobOf(ev);
  assert.equal(job.status, "processing", "claim left to expire");
  assert.equal(job.frozenCode, null);
  await sweepAfter({ ...d, jobs: svc.mongoMemberInvoiceJobStore }, svc.MEMBER_INVOICE_JOB_LEASE_MS + 1);
  job = await jobOf(ev);
  assert.equal(job.status, "completed");
  assert.equal(job.outcome.result, "already_invoiced");
  assert.equal(await invoicesOf(ev), 1);
});

test("a no-fee category completes without an invoice", async () => {
  const ev = event({ category: "Undergraduate Student" });
  await listener.handleMemberCreated(ev, deps());
  const job = await jobOf(ev);
  assert.equal(job.status, "completed");
  assert.equal(job.outcome.result, "no_fee");
  assert.equal(await invoicesOf(ev), 0);
});

// ---------------------------------------------------------------- no automatic correction of historical records

test("historical: an invoice posted before jobs existed (another year's docNo) is found; a new message posts no second one", async () => {
  const ev = event();
  const { invoice } = await import("../controllers/journal.controller.js");
  let err = null;
  await invoice({ tenantId: TENANT, ctx: { tenantId: TENANT }, body: { date: "2026-06-01", docNo: `INV-2026-${keyOf(ev)}`, memberId: ev.data.memberId, annualFee: ANNUAL, incomeCode: "4000", categoryName: "General All Grades", periodBucket: "current", joinDate: "2026-06-01" } }, { created() {} }, (e) => { err = e; });
  assert.equal(err, null, err?.message);
  await listener.handleMemberCreated(ev, deps());
  assert.equal(await invoicesOf(ev), 1);
  assert.equal((await jobOf(ev)).outcome.result, "already_invoiced");
});

test("historical: a member whose invoice was lost before this change (no invoice, no job) is left untouched by the sweep", async () => {
  const before = await GL.countDocuments({ tenantId: TENANT });
  const r = await svc.runDueMemberInvoiceJobs({}, deps());
  assert.equal(r.ran, 0);
  assert.equal(await GL.countDocuments({ tenantId: TENANT }), before);
  assert.equal(await MemberInvoiceJob.countDocuments({}), 0);
});

// ---------------------------------------------------------------- wiring

test("wiring: the sweep starts outside tests and stops at shutdown; the job indexes are created at connect (source checks)", async () => {
  const fs = await import("node:fs");
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
  const app = read("../app.js");
  const guarded = app.slice(app.indexOf('if (process.env.NODE_ENV !== "test") {'), app.indexOf("}", app.indexOf('if (process.env.NODE_ENV !== "test") {')));
  assert.match(guarded, /startMemberInvoiceRecoveryCron\(\)/);
  assert.match(read("../services/shutdown.coordinator.js"), /stopMemberInvoiceRecoveryCron\(\)/);
  assert.match(read("../config/db.js"), /ensureMemberInvoiceJobIndexes\(\)/);
});
