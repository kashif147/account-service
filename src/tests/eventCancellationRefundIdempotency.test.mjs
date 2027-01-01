// P0 (owner 2026-12-31): events.event.cancelled.v1 must never refund a payment twice or post its refund
// ledger entry twice, also when two copies of the message run at once; a Refund recorded without its ledger
// entry (a crash in between) is completed on redelivery, once. Throwaway replica set, real Refund / Payment /
// ledger posting; Stripe is a fictional fake. Fictional data only.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { models, stop } = await startLedgerDb("event_cancel_refund_idempotency_test");
const { GL } = models;
const { default: Payment } = await import("../models/payment.model.js");
const { default: Refund, ensureEventCancellationRefundIndex, EVENT_CANCELLATION_KEY_INDEX } = await import("../models/refund.model.js");
const svc = await import("../services/eventCancellationRefund.service.js");
const { postBalancedJournal } = await import("../controllers/journal.controller.js");
after(stop);

const silent = { info() {}, warn() {}, error() {}, debug() {} };
let seq = 0;

beforeEach(async () => {
  await Refund.collection.deleteMany({});
  await Payment.collection.deleteMany({});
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
// a barrier: every copy waits at Refund.create until all `n` copies have read "no refund yet"
function barrierDeps(n, extra = {}) {
  let waiting = 0;
  let release;
  const all = new Promise((r) => { release = r; });
  const calls = { create: 0, created: 0, duplicate: 0 };
  const RefundProxy = {
    findOne: (...a) => Refund.findOne(...a),
    aggregate: (...a) => Refund.aggregate(...a),
    updateOne: (...a) => Refund.updateOne(...a),
    create: async (doc) => {
      calls.create += 1;
      waiting += 1;
      if (waiting === n) release();
      await all;
      try {
        const out = await Refund.create(doc);
        calls.created += 1;
        return out;
      } catch (e) {
        if (e?.code === 11000) calls.duplicate += 1;
        throw e;
      }
    },
  };
  return { calls, deps: { Payment, Refund: RefundProxy, getStripe: () => { throw new Error("no Stripe here"); }, postBalancedJournal, logger: silent, ensureRefundKeyIndex: ensureEventCancellationRefundIndex, ...extra } };
}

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

test("index: created explicitly and confirmed; partial (rows without the key are not indexed); a second Refund with the same key is refused", async () => {
  assert.equal(await ensureEventCancellationRefundIndex(), true);
  const idx = (await Refund.collection.indexes()).find((i) => i.name === EVENT_CANCELLATION_KEY_INDEX);
  assert.ok(idx?.unique);
  assert.deepEqual(idx.key, { tenantId: 1, eventCancellationKey: 1 });
  const base = { tenantId: TENANT, mode: "external", amount: 1, currency: "eur" };
  await Refund.create(base);
  await Refund.create(base); // two refunds without the key: allowed (every other refund, and earlier rows)
  await Refund.create({ ...base, eventCancellationKey: "evtcancel:x" });
  await assert.rejects(Refund.create({ ...base, eventCancellationKey: "evtcancel:x" }), (e) => e.code === 11000);
  await Refund.create({ ...base, tenantId: "dddddddddddddddddddddddd", eventCancellationKey: "evtcancel:x" }); // per tenant
});

test("P0 manual payment: four copies of the message at once (all past the read) create ONE Refund and ONE ledger entry", async () => {
  const p = await newPayment({ mode: "external" });
  const { calls, deps } = barrierDeps(4);
  const out = await Promise.all([1, 2, 3, 4].map(() => svc.processEventCancellationRefunds(payloadFor(p), deps)));
  assert.equal(calls.create, 4, "control: every copy reached the create (the race really happened)");
  assert.equal(calls.created, 1);
  assert.equal(calls.duplicate, 3);
  const refunds = await refundsOf(p);
  assert.equal(refunds.length, 1, "one Refund");
  assert.equal(refunds[0].eventCancellationKey, `evtcancel:${p._id}`);
  assert.equal(refunds[0].amount, 5000);
  const gl = await GL.find({ tenantId: TENANT, docNo: `RFD-EVT-${refunds[0]._id}` }).lean();
  assert.equal(gl.length, 1, "one ledger entry");
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: { $regex: /^RFD-EVT-/ } }), 1);
  assert.equal(refunds[0].glStatus, "posted");
  assert.equal((await Payment.findById(p._id).lean()).status, "refunded");
  const results = out.flatMap((o) => o.results);
  assert.ok(results.every((r) => !r.error), JSON.stringify(results));
  assert.equal(results.filter((r) => r.refundId === String(refunds[0]._id)).length, 4, "every copy reports the one Refund");
});

test("P0 Stripe payment: copies at once call Stripe with one idempotency key and record ONE Refund and ONE ledger entry", async () => {
  const p = await newPayment({ mode: "stripe" });
  const stripeCalls = [];
  const fakeStripe = {
    refunds: {
      list: async () => ({ data: [] }), // the copies all read before any refund exists (the race)
      create: async (params, opts) => {
        stripeCalls.push(opts.idempotencyKey);
        return { id: `re_fictional_${opts.idempotencyKey}`, charge: "ch_fictional" }; // Stripe: same key, same refund
      },
    },
  };
  const { calls, deps } = barrierDeps(3, { getStripe: () => fakeStripe });
  await Promise.all([1, 2, 3].map(() => svc.processEventCancellationRefunds(payloadFor(p), deps)));
  assert.equal(calls.create, 3, "control: every copy reached the create");
  assert.deepEqual([...new Set(stripeCalls)], [`event-cancel-refund:${p._id}`]);
  const refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: `RFD-EVT-${refunds[0]._id}` }), 1);
  assert.equal((await Payment.findById(p._id).lean()).status, "refunded");
});

test("provider: a Stripe refund made but never recorded (crash) is adopted on a late replay - no second Stripe refund, even after the idempotency key expired", async () => {
  const p = await newPayment({ mode: "stripe" });
  const made = []; // the fake forgets idempotency keys (as Stripe does after 24 hours): every create is a new refund
  const fakeStripe = {
    refunds: {
      list: async ({ payment_intent }) => ({ data: made.filter((r) => r.payment_intent === payment_intent) }),
      create: async (params) => {
        const r = { id: `re_fictional_${made.length + 1}`, charge: "ch_fictional", status: "succeeded", payment_intent: params.payment_intent, metadata: params.metadata, amount: params.amount };
        made.push(r);
        return r;
      },
    },
  };
  const base = { ...barrierDeps(1).deps, Refund, getStripe: () => fakeStripe };
  // first delivery: Stripe refunds, then the process dies before the Refund is recorded
  const crashing = { ...base, Refund: { ...base.Refund, findOne: (...a) => Refund.findOne(...a), aggregate: (...a) => Refund.aggregate(...a), create: async () => { throw new Error("simulated crash after the Stripe refund"); } } };
  const first = await svc.processEventCancellationRefunds(payloadFor(p), crashing);
  assert.equal(first.results[0].error, "refund_failed");
  assert.equal(made.length, 1, "one Stripe refund made");
  assert.equal((await refundsOf(p)).length, 0, "not recorded");
  // a replay long after (key expired): the existing Stripe refund is found and recorded, none created
  const second = await svc.processEventCancellationRefunds(payloadFor(p), base);
  assert.ok(!second.results[0].error, JSON.stringify(second));
  assert.equal(made.length, 1, "no second Stripe refund");
  const refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].stripe.refundId, "re_fictional_1");
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: `RFD-EVT-${refunds[0]._id}` }), 1);
  // and a Stripe refund of an earlier version (metadata eventId + registrationId, no key) is recognised too
  const p2 = await newPayment({ mode: "stripe" });
  made.push({ id: "re_fictional_old", status: "succeeded", payment_intent: p2.stripe.paymentIntentId, metadata: { eventId: "EVT-FICTIONAL", registrationId: p2.registrationId }, amount: 5000 });
  await svc.processEventCancellationRefunds(payloadFor(p2), base);
  assert.equal(made.length, 2, "no new Stripe refund for the earlier version's refund");
  assert.equal((await refundsOf(p2))[0].stripe.refundId, "re_fictional_old");
});

test("lost effect: a crash after the Refund was recorded and before its ledger entry is completed on redelivery, once; later deliveries change nothing", async () => {
  const p = await newPayment({ mode: "external" });
  const crash = new Error("simulated process crash after Refund.create");
  const base = barrierDeps(1).deps;
  const crashing = { ...base, Payment: { findOne: (...a) => Payment.findOne(...a), updateOne: async () => { throw crash; } } };
  const first = await svc.processEventCancellationRefunds(payloadFor(p), crashing);
  assert.equal(first.results[0].error, "refund_failed");
  let refunds = await refundsOf(p);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].glStatus, undefined, "recorded, no ledger entry");
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: { $regex: /^RFD-EVT-/ } }), 0);
  // redelivery with the real dependencies: completed under the same docNo
  const deps = { ...barrierDeps(1).deps, Refund };
  const second = await svc.processEventCancellationRefunds(payloadFor(p), deps);
  assert.equal(second.results[0].completedExisting, true, JSON.stringify(second));
  refunds = await refundsOf(p);
  assert.equal(refunds.length, 1, "no second Refund");
  assert.equal(refunds[0].glStatus, "posted");
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: `RFD-EVT-${refunds[0]._id}` }), 1);
  assert.equal((await Payment.findById(p._id).lean()).status, "refunded");
  const third = await svc.processEventCancellationRefunds(payloadFor(p), deps);
  assert.equal(third.results[0].reason, "already_refunded");
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: { $regex: /^RFD-EVT-/ } }), 1);
});

test("a refused ledger posting (gl_failed) is left for finance: a redelivery posts nothing and creates nothing", async () => {
  const p = await newPayment({ mode: "external" });
  await Refund.create({ tenantId: TENANT, paymentId: p._id, mode: "external", amount: 5000, currency: "eur", eventCancellationKey: `evtcancel:${p._id}`, glStatus: "gl_failed", metadata: new Map([["reason", "event_cancellation"]]) });
  const out = await svc.processEventCancellationRefunds(payloadFor(p), { ...barrierDeps(1).deps, Refund });
  assert.equal(out.results[0].reason, "already_refunded_gl_failed");
  assert.equal((await refundsOf(p)).length, 1);
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: { $regex: /^RFD-EVT-/ } }), 0);
});

test("a Refund created before the key existed (reason only, posted) is still found: a redelivery is a no-op", async () => {
  const p = await newPayment({ mode: "external" });
  await Refund.create({ tenantId: TENANT, paymentId: p._id, mode: "external", amount: 5000, currency: "eur", glStatus: "posted", metadata: new Map([["reason", "event_cancellation"]]) });
  const out = await svc.processEventCancellationRefunds(payloadFor(p), { ...barrierDeps(1).deps, Refund });
  assert.equal(out.results[0].reason, "already_refunded");
  assert.equal((await refundsOf(p)).length, 1);
});

test("a Refund created before the key existed WITHOUT a ledger outcome is historical: reported, never posted automatically", async () => {
  const p = await newPayment({ mode: "external" });
  const errors = [];
  await Refund.create({ tenantId: TENANT, paymentId: p._id, mode: "external", amount: 5000, currency: "eur", metadata: new Map([["reason", "event_cancellation"]]) });
  const deps = { ...barrierDeps(1).deps, Refund, logger: { ...silent, error: (o) => errors.push(o) } };
  const out = await svc.processEventCancellationRefunds(payloadFor(p), deps);
  assert.equal(out.results[0].reason, "already_refunded_gl_unconfirmed");
  assert.ok(errors.some((e) => e?.alert === "EVENT_REFUND_LEDGER_UNCONFIRMED"));
  assert.equal((await refundsOf(p)).length, 1);
  assert.equal(await GL.countDocuments({ tenantId: TENANT, docNo: { $regex: /^RFD-EVT-/ } }), 0);
  assert.equal((await Payment.findById(p._id).lean()).status, "succeeded", "nothing changed");
});

test("fail closed: with the unique key not confirmed nothing is refunded (no Refund, no Stripe call) and the message is retried (thrown)", async () => {
  const p = await newPayment({ mode: "stripe" });
  let stripeCalled = false;
  const deps = { ...barrierDeps(1).deps, Refund, getStripe: () => { stripeCalled = true; return {}; }, ensureRefundKeyIndex: async () => false };
  await assert.rejects(svc.processEventCancellationRefunds(payloadFor(p), deps), /EVENT_REFUND_GUARD_UNCONFIRMED/);
  await assert.rejects(svc.processEventCancellationRefunds(payloadFor(p), { ...deps, ensureRefundKeyIndex: async () => { throw new Error("db down"); } }), /EVENT_REFUND_GUARD_UNCONFIRMED/);
  assert.equal(stripeCalled, false);
  assert.equal((await refundsOf(p)).length, 0);
  assert.equal((await Payment.findById(p._id).lean()).status, "succeeded");
});
