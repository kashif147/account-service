// events.event.cancelled.v1 refunds. P0 (owner 2026-12-31): never a second Refund, ledger entry or Stripe refund for a
// payment, also for concurrent copies and late replays. D2 durable recovery (owner 2026-12-31): the message is
// acknowledged only once each candidate's job is stored; a refund that did not complete (at any step) is completed by
// the job's stored retries, never by the broker message or an in-memory timer; historical refunds with an uncertain
// ledger outcome stay frozen for finance. Throwaway replica set, real Refund / Payment / job / ledger posting; Stripe
// is a fictional fake. Fictional data only.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { models, stop } = await startLedgerDb("event_cancel_refund_idempotency_test");
const { GL } = models;
const { default: Payment } = await import("../models/payment.model.js");
const { default: Refund, ensureEventCancellationRefundIndex, EVENT_CANCELLATION_KEY_INDEX } = await import("../models/refund.model.js");
const { default: EventRefundJob, EVENT_REFUND_JOB_INDEX } = await import("../models/eventRefundJob.model.js");
const svc = await import("../services/eventCancellationRefund.service.js");
const { postBalancedJournal } = await import("../controllers/journal.controller.js");
const { AppError } = await import("../errors/AppError.js");
after(stop);

const silent = { info() {}, warn() {}, error() {}, debug() {} };
let seq = 0;

beforeEach(async () => {
  await Refund.collection.deleteMany({});
  await Payment.collection.deleteMany({});
  await EventRefundJob.collection.deleteMany({});
  await GL.deleteMany({ tenantId: TENANT, docNo: { $regex: /^RFD-EVT-/ } });
});

async function newPayment({ mode = "external", amount = 5000 } = {}) {
  seq += 1;
  return Payment.create({
    tenantId: TENANT,
    purpose: "eventRegistration",
    ledgerDomain: "events",
    registrationId: `reg-${seq}`,
    profileId: `prof-${seq}`,
    eventCategoryCode: "CPD",
    amount,
    currency: "eur",
    status: "succeeded",
    mode,
    ...(mode === "stripe" ? { stripe: { paymentIntentId: `pi_fictional_${seq}` } } : {}),
  });
}
const payloadFor = (p) => ({
  tenantId: TENANT,
  eventId: `msg-${p._id}`,
  data: { eventId: "EVT-FICTIONAL", tenantId: TENANT, refundCandidates: [{ registrationId: p.registrationId, paymentId: String(p._id) }] },
});
const refundsOf = (p) => Refund.find({ tenantId: TENANT, paymentId: p._id }).lean();
const jobOf = (p) => EventRefundJob.findOne({ tenantId: TENANT, paymentId: String(p._id) }).lean();
const glCount = () => GL.countDocuments({ tenantId: TENANT, docNo: { $regex: /^RFD-EVT-/ } });

// a controllable clock: retries become due only when the test moves it on
function clock(start = Date.now()) {
  let t = start;
  return { now: () => new Date(t), advance: (ms) => { t += ms; } };
}
function deps(over = {}) {
  const c = over.clock || clock();
  const { clock: _c, ...rest } = over;
  return { ...svc.defaultEventRefundDeps, logger: silent, sleep: async () => {}, now: c.now, getStripe: () => { throw new Error("no Stripe here"); }, ...rest, _clock: c };
}
const RefundWith = (over) => ({
  findOne: (...a) => Refund.findOne(...a),
  aggregate: (...a) => Refund.aggregate(...a),
  updateOne: (...a) => Refund.updateOne(...a),
  create: (...a) => Refund.create(...a),
  ...over,
});
const sweepAfter = async (d, ms) => {
  d._clock.advance(ms);
  return svc.runDueEventRefundJobs({}, d);
};
function fakeStripe({ forgetKeys = false } = {}) {
  const made = [];
  const keys = new Map();
  return {
    made,
    refunds: {
      list: async ({ payment_intent }) => ({ data: made.filter((r) => r.payment_intent === payment_intent) }),
      create: async (params, opts) => {
        if (!forgetKeys && keys.has(opts?.idempotencyKey)) return keys.get(opts.idempotencyKey);
        const r = { id: `re_fictional_${made.length + 1}`, charge: "ch_fictional", status: "succeeded", payment_intent: params.payment_intent, metadata: params.metadata, amount: params.amount };
        made.push(r);
        if (opts?.idempotencyKey) keys.set(opts.idempotencyKey, r);
        return r;
      },
    },
  };
}

// ---------------------------------------------------------------- indexes and gates

// first in the file: nothing before it has called the check, so the module's cache is still empty
test("gate: a failed index check is not cached - the next call retries and confirms (fail, then succeed)", async () => {
  const realCreate = Refund.collection.createIndex;
  let calls = 0;
  Refund.collection.createIndex = async function (...a) {
    calls += 1;
    if (calls === 1) throw new Error("transient: not primary");
    return realCreate.apply(this, a);
  };
  try {
    await assert.rejects(ensureEventCancellationRefundIndex(), /transient/);
    assert.equal(await ensureEventCancellationRefundIndex(), true, "second call retried and confirmed");
    assert.equal(calls, 2);
    assert.equal(await ensureEventCancellationRefundIndex(), true, "confirmed result cached");
    assert.equal(calls, 2);
  } finally {
    Refund.collection.createIndex = realCreate;
  }
});

test("indexes: the refund key (partial, per tenant) and the job key are created explicitly and enforced", async () => {
  assert.equal(await ensureEventCancellationRefundIndex(), true);
  const idx = (await Refund.collection.indexes()).find((i) => i.name === EVENT_CANCELLATION_KEY_INDEX);
  assert.ok(idx?.unique);
  assert.deepEqual(idx.key, { tenantId: 1, eventCancellationKey: 1 });
  const base = { tenantId: TENANT, mode: "external", amount: 1, currency: "eur" };
  await Refund.create(base);
  await Refund.create(base); // refunds without the key: allowed (every other refund, and earlier rows)
  await Refund.create({ ...base, eventCancellationKey: "evtcancel:x" });
  await assert.rejects(Refund.create({ ...base, eventCancellationKey: "evtcancel:x" }), (e) => e.code === 11000);
  await Refund.create({ ...base, tenantId: "dddddddddddddddddddddddd", eventCancellationKey: "evtcancel:x" });
  const { ensureEventRefundJobIndexes } = await import("../models/eventRefundJob.model.js");
  assert.equal(await ensureEventRefundJobIndexes(), true);
  const jidx = (await EventRefundJob.collection.indexes()).find((i) => i.name === EVENT_REFUND_JOB_INDEX);
  assert.ok(jidx?.unique);
  assert.deepEqual(jidx.key, { tenantId: 1, paymentId: 1 });
  await EventRefundJob.create({ tenantId: TENANT, paymentId: "p-x" });
  await assert.rejects(EventRefundJob.create({ tenantId: TENANT, paymentId: "p-x" }), (e) => e.code === 11000);
});

// ---------------------------------------------------------------- duplicates (P0)

test("P0 manual payment: four copies at once store ONE job; one claims it; ONE Refund and ONE ledger entry", async () => {
  const p = await newPayment({ mode: "external" });
  const d = deps({ Refund });
  const out = await Promise.all([1, 2, 3, 4].map(() => svc.processEventCancellationRefunds(payloadFor(p), d)));
  assert.equal(await EventRefundJob.countDocuments({ tenantId: TENANT, paymentId: String(p._id) }), 1, "one job");
  const results = out.flatMap((o) => o.results);
  assert.equal(results.filter((r) => r.refundId).length, 1, JSON.stringify(results));
  assert.ok(results.every((r) => !r.error), JSON.stringify(results));
  const refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].glStatus, "posted");
  assert.equal(await glCount(), 1);
  assert.equal((await Payment.findById(p._id).lean()).status, "refunded");
  const job = await jobOf(p);
  assert.equal(job.status, "completed");
  assert.equal(job.outcome.result, "refunded");
  assert.equal(job.attempts, 1);
});

test("P0 defence in depth: even if every copy got past the job claim, the unique key leaves ONE Refund and ONE ledger entry", async () => {
  const p = await newPayment({ mode: "external" });
  let waiting = 0;
  let release;
  const all = new Promise((r) => { release = r; });
  const calls = { create: 0, duplicate: 0 };
  const alwaysClaim = {
    ...svc.mongoJobStore,
    claim: async ({ jobId, tenantId, claimId, now }) => ({ ...(await EventRefundJob.findOne({ _id: jobId, tenantId }).lean()), claimId, attempts: 1, claimedAt: now }),
    finish: async () => true,
  };
  const RefundProxy = RefundWith({
    create: async (doc) => {
      calls.create += 1;
      waiting += 1;
      if (waiting === 4) release();
      await all;
      try {
        return await Refund.create(doc);
      } catch (e) {
        if (e?.code === 11000) calls.duplicate += 1;
        throw e;
      }
    },
  });
  const d = deps({ Refund: RefundProxy, jobs: alwaysClaim });
  await Promise.all([1, 2, 3, 4].map(() => svc.processEventCancellationRefunds(payloadFor(p), d)));
  assert.equal(calls.create, 4, "control: all four reached the create");
  assert.equal(calls.duplicate, 3);
  const refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: `RFD-EVT-${refunds[0]._id}` }), 1);
});

test("P0 Stripe: three copies at once make ONE Stripe refund (one call), ONE Refund, ONE ledger entry", async () => {
  const p = await newPayment({ mode: "stripe" });
  const stripe = fakeStripe();
  const d = deps({ Refund, getStripe: () => stripe });
  await Promise.all([1, 2, 3].map(() => svc.processEventCancellationRefunds(payloadFor(p), d)));
  assert.equal(stripe.made.length, 1);
  const refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].stripe.refundId, "re_fictional_1");
  assert.equal(await glCount(), 1);
});

test("a redelivery or dead-letter replay after completion adds no work (the job is found)", async () => {
  const p = await newPayment({ mode: "stripe" });
  const stripe = fakeStripe({ forgetKeys: true });
  const d = deps({ Refund, getStripe: () => stripe });
  await svc.processEventCancellationRefunds(payloadFor(p), d);
  const again = await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal(again.results[0].reason, "job_completed");
  assert.equal(stripe.made.length, 1);
  assert.equal((await refundsOf(p)).length, 1);
  assert.equal(await glCount(), 1);
});

// ---------------------------------------------------------------- durable intake

test("intake: the message is not acknowledged until the job is stored (store down twice: the handler waits, never throws); nothing is refunded before", async () => {
  const p = await newPayment({ mode: "external" });
  let fails = 2;
  const sleeps = [];
  const flaky = { ...svc.mongoJobStore, accept: async (a) => { if (fails-- > 0) throw new Error("db unavailable"); return svc.mongoJobStore.accept(a); } };
  const d = deps({ Refund, jobs: flaky, sleep: async (ms) => { sleeps.push(ms); assert.equal((await refundsOf(p)).length, 0, "nothing refunded while not stored"); } });
  const out = await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal(sleeps.length, 2, "waited twice, message held");
  assert.equal(out.accepted, 1);
  assert.equal((await refundsOf(p)).length, 1);
  assert.equal((await jobOf(p)).status, "completed");
});

test("intake: job index unconfirmed -> the handler keeps the message (waits); with a bounded wait (test setting) it throws, and nothing was refunded", async () => {
  const p = await newPayment({ mode: "external" });
  const d = deps({ Refund, jobs: { ...svc.mongoJobStore, ensureReady: async () => false }, intakeMaxWaitMs: 0 });
  await assert.rejects(svc.processEventCancellationRefunds(payloadFor(p), d), /EVENT_REFUND_JOB_INDEX_UNCONFIRMED/);
  assert.equal((await refundsOf(p)).length, 0);
  assert.equal(await EventRefundJob.countDocuments({}), 0);
});

test("fail closed: refund key unconfirmed -> job stored, acknowledged, nothing refunded (no Stripe call); the sweep refunds once after the key is confirmed", async () => {
  const p = await newPayment({ mode: "stripe" });
  const stripe = fakeStripe();
  let ready = false;
  const d = deps({ Refund, getStripe: () => stripe, ensureRefundKeyIndex: async () => ready });
  const out = await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal(out.deferred, true);
  assert.equal((await jobOf(p)).status, "pending");
  assert.equal(stripe.made.length, 0);
  assert.equal((await refundsOf(p)).length, 0);
  const blocked = await svc.runDueEventRefundJobs({}, d);
  assert.equal(blocked.guard, false, "the sweep also refuses while the key is unconfirmed");
  assert.equal(stripe.made.length, 0);
  ready = true;
  const swept = await svc.runDueEventRefundJobs({}, d);
  assert.equal(swept.ran, 1);
  assert.equal(stripe.made.length, 1);
  assert.equal((await refundsOf(p)).length, 1);
  assert.equal(await glCount(), 1);
  assert.equal((await jobOf(p)).status, "completed");
});

// ---------------------------------------------------------------- recovery at every step boundary

test("boundary: Stripe refunded, Refund never recorded -> retry later adopts the Stripe refund (none created), records and posts once", async () => {
  const p = await newPayment({ mode: "stripe" });
  const stripe = fakeStripe({ forgetKeys: true }); // as after Stripe dropped the key
  let crash = true;
  const d = deps({ Refund: RefundWith({ create: async (doc) => { if (crash) { crash = false; throw new Error("crash after Stripe"); } return Refund.create(doc); } }), getStripe: () => stripe });
  const first = await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal(first.results[0].retryScheduled, true);
  assert.equal(stripe.made.length, 1);
  assert.equal((await refundsOf(p)).length, 0);
  const replay = await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal(replay.results[0].reason, "not_due", "a replay before the retry is due adds no work");
  assert.equal((await sweepAfter(d, 30e3)).ran, 0, "not yet due");
  assert.equal((await sweepAfter(d, 60e3)).ran, 1);
  assert.equal(stripe.made.length, 1, "no second Stripe refund");
  const refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].stripe.refundId, "re_fictional_1");
  assert.equal(await glCount(), 1);
  const job = await jobOf(p);
  assert.equal(job.status, "completed");
  assert.equal(job.attempts, 2);
  assert.deepEqual(job.history.map((h) => h.outcome), ["accepted", "retry", "completed"]);
});

test("boundary: Refund recorded, payment status update failed -> Refund stays pending; the retry completes it (no second Refund), posts once", async () => {
  const p = await newPayment({ mode: "external" });
  let fail = true;
  const PaymentProxy = { findOne: (...a) => Payment.findOne(...a), updateOne: async (...a) => { if (fail) { fail = false; throw new Error("db blip"); } return Payment.updateOne(...a); } };
  const d = deps({ Refund, Payment: PaymentProxy });
  const first = await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal(first.results[0].retryScheduled, true);
  let refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].glStatus, "pending", "recorded, durably owned by its job");
  assert.equal(await glCount(), 0);
  await sweepAfter(d, 61e3);
  refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].glStatus, "posted");
  assert.equal(await glCount(), 1);
  assert.equal((await Payment.findById(p._id).lean()).status, "refunded");
});

test("boundary: ledger unavailable (503) -> NOT gl_failed: Refund pending, retried, posted once", async () => {
  const p = await newPayment({ mode: "external" });
  let fail = true;
  const d = deps({ Refund, postBalancedJournal: async (a) => { if (fail) { fail = false; throw new AppError("Ledger transactions are unavailable", 503, "LEDGER_TRANSACTIONS_UNAVAILABLE"); } return postBalancedJournal(a); } });
  await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal((await refundsOf(p))[0].glStatus, "pending");
  assert.equal((await jobOf(p)).status, "pending");
  await sweepAfter(d, 61e3);
  assert.equal((await refundsOf(p))[0].glStatus, "posted");
  assert.equal(await glCount(), 1);
  assert.equal((await jobOf(p)).status, "completed");
});

test("definitive ledger refusal (4xx) -> gl_failed, job frozen for finance (EVENT_REFUND_LEDGER_REFUSED); nothing retried", async () => {
  const p = await newPayment({ mode: "external" });
  let calls = 0;
  const d = deps({ Refund, postBalancedJournal: async () => { calls += 1; throw AppError.badRequest("Unknown account 4510"); } });
  await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal((await refundsOf(p))[0].glStatus, "gl_failed");
  const job = await jobOf(p);
  assert.equal(job.status, "review");
  assert.equal(job.frozenCode, "EVENT_REFUND_LEDGER_REFUSED");
  await sweepAfter(d, 24 * 3600e3);
  assert.equal(calls, 1, "not retried");
});

test("a worker that died mid-attempt: its claim is taken over after the lease (not before), and the refund completes once", async () => {
  const p = await newPayment({ mode: "external" });
  const c = clock();
  const d = deps({ Refund, clock: c });
  const job = await svc.mongoJobStore.accept({ tenantId: TENANT, paymentId: String(p._id), registrationId: p.registrationId, eventId: "EVT-FICTIONAL", now: c.now() });
  await EventRefundJob.updateOne({ _id: job._id }, { $set: { status: "processing", claimId: "dead-worker", claimedAt: c.now(), attempts: 1 } });
  assert.equal((await sweepAfter(d, 60e3)).ran, 0, "inside the lease: not taken");
  assert.equal((await sweepAfter(d, svc.EVENT_REFUND_JOB_LEASE_MS)).ran, 1);
  assert.equal((await refundsOf(p)).length, 1);
  const after1 = await jobOf(p);
  assert.equal(after1.status, "completed");
  assert.equal(after1.attempts, 2);
});

test("two sweeps at once on the same due job: one claims it, one Refund", async () => {
  const p = await newPayment({ mode: "external" });
  const c = clock();
  const d = deps({ Refund, clock: c });
  await svc.mongoJobStore.accept({ tenantId: TENANT, paymentId: String(p._id), registrationId: p.registrationId, eventId: "EVT-FICTIONAL", now: c.now() });
  const rs = await Promise.all([svc.runDueEventRefundJobs({}, d), svc.runDueEventRefundJobs({}, d)]);
  const claimed = rs.flatMap((r) => r.results).filter((r) => r.refundId);
  assert.equal(claimed.length, 1, JSON.stringify(rs));
  assert.equal((await refundsOf(p)).length, 1);
});

test("attempts used up -> frozen for finance review (EVENT_REFUND_RECOVERY_EXHAUSTED); no further attempt", async () => {
  const p = await newPayment({ mode: "external" });
  let calls = 0;
  const d = deps({ Refund, Payment: { findOne: async () => { calls += 1; throw new Error("still failing"); }, updateOne: (...a) => Payment.updateOne(...a) } });
  await svc.processEventCancellationRefunds(payloadFor(p), d);
  for (const ms of svc.EVENT_REFUND_RETRY_DELAYS_MS) await sweepAfter(d, ms + 1);
  const job = await jobOf(p);
  assert.equal(job.status, "review");
  assert.equal(job.frozenCode, "EVENT_REFUND_RECOVERY_EXHAUSTED");
  assert.equal(job.attempts, svc.EVENT_REFUND_MAX_ATTEMPTS);
  assert.equal(calls, svc.EVENT_REFUND_MAX_ATTEMPTS);
  await sweepAfter(d, 24 * 3600e3);
  assert.equal(calls, svc.EVENT_REFUND_MAX_ATTEMPTS, "frozen: not attempted again");
  assert.equal((await refundsOf(p)).length, 0);
});

test("the retry schedule stays well inside Stripe's idempotency-key retention (24 hours at least)", () => {
  const total = svc.EVENT_REFUND_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
  assert.ok(total < 6 * 3600e3, `${total} ms`);
  assert.equal(svc.EVENT_REFUND_MAX_ATTEMPTS, svc.EVENT_REFUND_RETRY_DELAYS_MS.length + 1);
});

// ---------------------------------------------------------------- concurrent workers, restarts, uncertain outcomes
// (owner 2027-01-01: recovery jobs protected against concurrent workers, duplicate delivery and restarts, including
// uncertain external refund and ledger outcomes)

test("uncertain Stripe outcome: the refund is made but the call times out -> the retry finds it (no second Stripe refund), records and posts once", async () => {
  const p = await newPayment({ mode: "stripe" });
  const stripe = fakeStripe({ forgetKeys: true }); // even without Stripe's key memory
  const realCreate = stripe.refunds.create;
  let first = true;
  stripe.refunds.create = async (...a) => {
    const r = await realCreate(...a);
    if (first) { first = false; throw Object.assign(new Error("ETIMEDOUT (fictional)"), { type: "StripeConnectionError" }); }
    return r;
  };
  const d = deps({ Refund, getStripe: () => stripe });
  const out = await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal(out.results[0].retryScheduled, true);
  assert.equal(stripe.made.length, 1, "Stripe made it");
  assert.equal((await refundsOf(p)).length, 0, "but it was not recorded");
  await sweepAfter(d, 61e3);
  assert.equal(stripe.made.length, 1, "no second Stripe refund");
  const refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].stripe.refundId, "re_fictional_1");
  assert.equal(await glCount(), 1);
  assert.equal((await jobOf(p)).status, "completed");
});

test("uncertain ledger outcome: the entry commits but the call fails -> the Refund stays pending; the retry finds the entry (same docNo), posts nothing twice", async () => {
  const p = await newPayment({ mode: "external" });
  let first = true;
  const d = deps({ Refund, postBalancedJournal: async (a) => { const r = await postBalancedJournal(a); if (first) { first = false; throw new Error("socket closed after commit (fictional)"); } return r; } });
  await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal(await glCount(), 1, "the entry committed");
  assert.equal((await refundsOf(p))[0].glStatus, "pending", "its outcome unknown to the job");
  assert.equal((await jobOf(p)).status, "pending");
  await sweepAfter(d, 61e3);
  assert.equal(await glCount(), 1, "not posted twice");
  const [refund] = await refundsOf(p);
  assert.equal(refund.glStatus, "posted");
  assert.equal(refund.glDocNo, `RFD-EVT-${refund._id}`);
  assert.equal((await jobOf(p)).status, "completed");
});

test("outcome write fails after a completed refund -> not counted as a failure (never frozen as exhausted); the next attempt records it, no second refund", async () => {
  const p = await newPayment({ mode: "external" });
  let failFinish = true;
  const jobs = { ...svc.mongoJobStore, finish: async (a) => { if (failFinish && a.set.status === "completed") { failFinish = false; throw new Error("db blip (fictional)"); } return svc.mongoJobStore.finish(a); } };
  const d = deps({ Refund, jobs, maxAttempts: 1 }); // even on the last attempt
  const out = await svc.processEventCancellationRefunds(payloadFor(p), d);
  assert.equal(out.results[0].outcomeRecorded, false);
  assert.ok(!out.results[0].error, JSON.stringify(out.results[0]));
  assert.equal((await refundsOf(p)).length, 1);
  let job = await jobOf(p);
  assert.equal(job.status, "processing", "claim left to expire");
  assert.notEqual(job.frozenCode, "EVENT_REFUND_RECOVERY_EXHAUSTED");
  // after the lease (a restart, or the sweep), the attempt finds the refund and records the outcome
  const d2 = deps({ Refund, clock: d._clock, maxAttempts: 7 });
  await sweepAfter(d2, svc.EVENT_REFUND_JOB_LEASE_MS + 1);
  job = await jobOf(p);
  assert.equal(job.status, "completed");
  assert.equal(job.outcome.reason, "already_refunded");
  assert.equal((await refundsOf(p)).length, 1);
  assert.equal(await glCount(), 1);
});

test("a slow worker whose lease expired: the takeover completes it; the slow worker's late outcome is refused (claim id), nothing twice", async () => {
  const p = await newPayment({ mode: "stripe" });
  const stripe = fakeStripe(); // Stripe keeps idempotency keys for at least 24 h: both workers get the same refund
  const c = clock();
  let releaseSlow;
  const slowGate = new Promise((r) => { releaseSlow = r; });
  let slowEntered;
  const entered = new Promise((r) => { slowEntered = r; });
  let slowOnce = true;
  const slowRefund = RefundWith({ create: async (doc) => { if (slowOnce) { slowOnce = false; slowEntered(); await slowGate; } return Refund.create(doc); } });
  const dSlow = deps({ Refund: slowRefund, getStripe: () => stripe, clock: c });
  const job = await svc.mongoJobStore.accept({ tenantId: TENANT, paymentId: String(p._id), registrationId: p.registrationId, eventId: "EVT-FICTIONAL", now: c.now() });
  const slow = svc.processEventRefundJob({ jobId: job._id, tenantId: TENANT }, dSlow);
  await entered; // the slow worker holds the claim, Stripe already called, Refund not yet recorded
  c.advance(svc.EVENT_REFUND_JOB_LEASE_MS + 1);
  const dFast = deps({ Refund, getStripe: () => stripe, clock: c });
  const fast = await svc.runDueEventRefundJobs({}, dFast);
  assert.equal(fast.ran, 1, "taken over after the lease");
  assert.equal((await jobOf(p)).status, "completed");
  releaseSlow();
  const late = await slow;
  assert.equal(late.outcomeRecorded, false, "the late outcome is refused by its old claim id");
  assert.equal(stripe.made.length, 1, "one Stripe refund");
  assert.equal((await refundsOf(p)).length, 1, "one Refund (the slow worker adopted the winner's)");
  assert.equal(await glCount(), 1);
  const final = await jobOf(p);
  assert.equal(final.status, "completed");
  assert.equal(final.attempts, 2);
});

test("a restart with nothing in memory: a fresh process (new dependencies) finds the stored job and completes it; a redelivered message adds no work", async () => {
  const p = await newPayment({ mode: "external" });
  const c = clock();
  // the first process stored the job, then died before processing it (no in-memory timer survives)
  await svc.mongoJobStore.accept({ tenantId: TENANT, paymentId: String(p._id), registrationId: p.registrationId, eventId: "EVT-FICTIONAL", now: c.now() });
  const fresh = deps({ Refund, clock: c });
  const swept = await svc.runDueEventRefundJobs({}, fresh);
  assert.equal(swept.ran, 1);
  assert.equal((await refundsOf(p)).length, 1);
  const again = await svc.processEventCancellationRefunds(payloadFor(p), fresh);
  assert.equal(again.results[0].reason, "job_completed");
  assert.equal((await refundsOf(p)).length, 1);
  assert.equal(await glCount(), 1);
});

// ---------------------------------------------------------------- historical rows stay frozen

test("a refused ledger posting (gl_failed) found later is left for finance: job frozen, nothing posted or created", async () => {
  const p = await newPayment({ mode: "external" });
  await Refund.create({ tenantId: TENANT, paymentId: p._id, mode: "external", amount: 5000, currency: "eur", eventCancellationKey: `evtcancel:${p._id}`, glStatus: "gl_failed", metadata: new Map([["reason", "event_cancellation"]]) });
  await svc.processEventCancellationRefunds(payloadFor(p), deps({ Refund }));
  const job = await jobOf(p);
  assert.equal(job.status, "review");
  assert.equal(job.frozenCode, "EVENT_REFUND_LEDGER_REFUSED");
  assert.equal((await refundsOf(p)).length, 1);
  assert.equal(await glCount(), 0);
});

test("a Refund from before the key (reason only, posted) is found: job completed, no second refund", async () => {
  const p = await newPayment({ mode: "external" });
  await Refund.create({ tenantId: TENANT, paymentId: p._id, mode: "external", amount: 5000, currency: "eur", glStatus: "posted", metadata: new Map([["reason", "event_cancellation"]]) });
  await svc.processEventCancellationRefunds(payloadFor(p), deps({ Refund }));
  const job = await jobOf(p);
  assert.equal(job.status, "completed");
  assert.equal(job.outcome.reason, "already_refunded");
  assert.equal((await refundsOf(p)).length, 1);
});

test("historical: a Refund from before the key WITHOUT a ledger outcome stays frozen for finance (never posted automatically)", async () => {
  const p = await newPayment({ mode: "external" });
  const errors = [];
  await Refund.create({ tenantId: TENANT, paymentId: p._id, mode: "external", amount: 5000, currency: "eur", metadata: new Map([["reason", "event_cancellation"]]) });
  const d = deps({ Refund, logger: { ...silent, error: (o) => errors.push(o) } });
  await svc.processEventCancellationRefunds(payloadFor(p), d);
  const job = await jobOf(p);
  assert.equal(job.status, "review");
  assert.equal(job.frozenCode, "EVENT_REFUND_LEDGER_UNCONFIRMED");
  assert.ok(errors.some((e) => e?.alert === "EVENT_REFUND_LEDGER_UNCONFIRMED"));
  await sweepAfter(d, 24 * 3600e3);
  assert.equal(await glCount(), 0);
  assert.equal((await Payment.findById(p._id).lean()).status, "succeeded", "nothing changed");
});

test("a Stripe refund of an earlier version (metadata eventId + registrationId, no key) is recognised and adopted", async () => {
  const p = await newPayment({ mode: "stripe" });
  const stripe = fakeStripe();
  stripe.made.push({ id: "re_fictional_old", status: "succeeded", payment_intent: p.stripe.paymentIntentId, metadata: { eventId: "EVT-FICTIONAL", registrationId: p.registrationId }, amount: 5000 });
  await svc.processEventCancellationRefunds(payloadFor(p), deps({ Refund, getStripe: () => stripe }));
  assert.equal(stripe.made.length, 1, "no new Stripe refund");
  assert.equal((await refundsOf(p))[0].stripe.refundId, "re_fictional_old");
});
