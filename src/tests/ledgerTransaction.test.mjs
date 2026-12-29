// Permanent posting protection (owner 2026-12-29; docs/design/BATCH_POSTING_PERMANENT_FIX.md 2.3, 2.12):
// postBalancedJournal writes the GL entry, its member-balance roll-up and its journal event (outbox) in
// ONE transaction, for every posting path. Fictional data, throwaway mongod (single-node replica set).
// Run: npm run test:node -- src/tests/ledgerTransaction.test.mjs
import test, { after } from "node:test";
import assert from "node:assert";
import { startLedgerDb, TENANT, invoiceLines } from "./helpers/ledgerTestDb.mjs";

const { mongoose, models, stop } = await startLedgerDb("ledger_transaction_test");
const { GL, MatBal, OutboxEvent } = models;
const { publisher } = await import("@projectShell/rabbitmq-middleware");
const journal = await import("../controllers/journal.controller.js");
const { relayOutboxOnce, republishOutboxEvent } = await import("../services/outbox.service.js");
after(stop);

const post = (docNo, memberId = "M-TX-1", amount = 1000, extra = {}) =>
  journal.postBalancedJournal({
    date: new Date("2026-06-01T00:00:00Z"),
    tenantId: TENANT,
    docType: "Invoice",
    docNo,
    memo: "fictional invoice",
    lines: invoiceLines(memberId, amount),
    ...extra,
  });
const glCount = (docNo) => GL.countDocuments({ tenantId: TENANT, docNo });
const outboxCount = (docNo) => OutboxEvent.countDocuments({ eventKey: `journal.created:${TENANT}:${docNo}` });
const balance = async (memberId) =>
  (await MatBal.find({ tenantId: TENANT, memberId, accountCode: "1400" }).lean()).reduce((s, b) => s + b.amount, 0);

// one crash point at a time: the patched write throws once, as a crash or a lost connection would
async function failingOnce(model, method, fn) {
  const real = model[method];
  let thrown = false;
  model[method] = function (...args) {
    if (!thrown) {
      thrown = true;
      throw new Error(`simulated crash in ${model.modelName}.${method}`);
    }
    return real.apply(this, args);
  };
  try {
    return await fn();
  } finally {
    model[method] = real;
  }
}

for (const [label, model, method] of [
  ["the GL write", () => GL, "create"],
  ["the balance roll-up", () => MatBal, "bulkWrite"],
  ["the outbox event", () => OutboxEvent, "updateOne"],
]) {
  test(`a crash at ${label} commits nothing; the retry posts once with its roll-up and one event`, async () => {
    const docNo = `TX-CRASH-${method}`;
    const member = `M-CRASH-${method}`;
    await assert.rejects(failingOnce(model(), method, () => post(docNo, member)), /simulated crash/);
    assert.deepEqual([await glCount(docNo), await balance(member), await outboxCount(docNo)], [0, 0, 0]);
    await post(docNo, member);
    await post(docNo, member); // a repeat is a replay
    assert.deepEqual([await glCount(docNo), await balance(member), await outboxCount(docNo)], [1, 1000, 1]);
  });
}

test("concurrent postings of one docNo: one entry, one roll-up, one event; every caller gets the entry", async () => {
  const docNo = "TX-CONCURRENT";
  const member = "M-CONCURRENT";
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => post(docNo, member)));
  assert.deepEqual(results.map((r) => r.status), Array(6).fill("fulfilled"), JSON.stringify(results.map((r) => r.reason?.message)));
  assert.ok(results.every((r) => r.value.docNo === docNo));
  assert.deepEqual([await glCount(docNo), await balance(member), await outboxCount(docNo)], [1, 1000, 1]);
});

// uncertain commit outcome: the transaction's result is unknown to the caller
async function withUncertainCommit({ committed }, fn) {
  const realStart = mongoose.startSession.bind(mongoose);
  mongoose.startSession = async (...a) => {
    const s = await realStart(...a);
    const realWith = s.withTransaction.bind(s);
    s.withTransaction = async (body, opts) => {
      if (committed) await realWith(body, opts);
      else await realWith(async (sess) => {
        await body(sess);
        throw Object.assign(new Error("simulated: aborted before commit"), { abortOnPurpose: true });
      }, opts).catch((e) => { if (!e.abortOnPurpose) throw e; });
      const err = new mongoose.mongo.MongoServerError({ message: "simulated: commit outcome unknown" });
      err.addErrorLabel("UnknownTransactionCommitResult");
      throw err;
    };
    return s;
  };
  try {
    return await fn();
  } finally {
    mongoose.startSession = realStart;
  }
}

test("uncertain commit that DID commit: the outcome is read back, the entry returned, nothing posted twice", async () => {
  const docNo = "TX-UNCERTAIN-COMMITTED";
  const out = await withUncertainCommit({ committed: true }, () => post(docNo, "M-UNC-1"));
  assert.equal(out.docNo, docNo);
  await post(docNo, "M-UNC-1"); // a retry afterwards is a replay
  assert.deepEqual([await glCount(docNo), await balance("M-UNC-1"), await outboxCount(docNo)], [1, 1000, 1]);
});

test("uncertain commit that did NOT commit: an error, nothing written; the retry posts once", async () => {
  const docNo = "TX-UNCERTAIN-ABORTED";
  await assert.rejects(withUncertainCommit({ committed: false }, () => post(docNo, "M-UNC-2")), /commit outcome unknown/);
  assert.deepEqual([await glCount(docNo), await balance("M-UNC-2"), await outboxCount(docNo)], [0, 0, 0]);
  await post(docNo, "M-UNC-2");
  assert.deepEqual([await glCount(docNo), await balance("M-UNC-2"), await outboxCount(docNo)], [1, 1000, 1]);
});

test("a caller's own transaction: the entry, roll-up and event commit or abort with the caller's writes", async () => {
  const docNo = "TX-CALLER-SESSION";
  await assert.rejects(
    journal.withLedgerTransaction(async (session) => {
      await post(docNo, "M-CALLER", 1000, { session });
      throw new Error("caller aborts after posting");
    }),
    /caller aborts/
  );
  assert.deepEqual([await glCount(docNo), await balance("M-CALLER"), await outboxCount(docNo)], [0, 0, 0]);
  await journal.withLedgerTransaction((session) => post(docNo, "M-CALLER", 1000, { session }));
  assert.deepEqual([await glCount(docNo), await balance("M-CALLER"), await outboxCount(docNo)], [1, 1000, 1]);
});

test("the journal event delivered through the outbox: same routing key and fields as the direct publish, no null for an absent field, a stable eventKey on redelivery", async () => {
  const docNo = "TX-EVENT-PARITY";
  await post(docNo, "M-EVENT", 2500, { operation: "fictional-op", userId: "user-x" });
  const sent = [];
  const real = publisher.publish;
  publisher.publish = async (eventType, data, options) => {
    sent.push({ eventType, data, options });
    return { success: true, eventId: `e${sent.length}` };
  };
  try {
    await relayOutboxOnce({ now: new Date(Date.now() + 1000) });
    await republishOutboxEvent(`journal.created:${TENANT}:${docNo}`);
    await relayOutboxOnce({ now: new Date(Date.now() + 1000) });
  } finally {
    publisher.publish = real;
  }
  const mine = sent.filter((x) => x.data?.docNo === docNo);
  assert.equal(mine.length, 2, "published, then redelivered");
  const [{ eventType, data, options }] = mine;
  assert.equal(eventType, "journal.created.v1");
  assert.equal(data.eventKey, `journal.created:${TENANT}:${docNo}`);
  assert.equal(mine[1].data.eventKey, data.eventKey, "consumers dedupe on a stable eventKey");
  assert.equal(data.docType, "Invoice");
  assert.equal(data.tenantId, TENANT);
  assert.equal(data.createdBy, "user-x");
  assert.equal(data.operation, "fictional-op");
  assert.equal(data.totalDebit, 2500);
  assert.equal(data.totalCredit, 2500);
  assert.equal(data.entries.length, 2);
  for (const k of ["reference", "profileId", "sourceApplicationId", "claimMemberId"]) {
    assert.ok(!(k in data), `${k} absent (not null) when not given`);
  }
  const nulls = Object.entries(data).filter(([, v]) => v === null).map(([k]) => k);
  // paymentMethod is null in the direct publish too (no method can be inferred from these lines)
  assert.deepEqual(nulls, ["paymentMethod"]);
  assert.equal(options.tenantId, TENANT);
  assert.equal(options.metadata.service, "account-service");
  assert.equal(options.metadata.source, "journal.controller");
  assert.equal(options.metadata.operation, "fictional-op");
  assert.equal((await OutboxEvent.findOne({ eventKey: data.eventKey }).lean()).status, "PUBLISHED");
});

test("the broker down: posting still succeeds and the event waits PENDING (not lost)", async () => {
  const docNo = "TX-BROKER-DOWN";
  await post(docNo, "M-BROKER");
  const real = publisher.publish;
  publisher.publish = async () => {
    throw new Error("simulated broker outage");
  };
  try {
    await relayOutboxOnce({ now: new Date(Date.now() + 1000) });
  } finally {
    publisher.publish = real;
  }
  const row = await OutboxEvent.findOne({ eventKey: `journal.created:${TENANT}:${docNo}` }).lean();
  assert.equal(row.status, "PENDING");
  assert.ok(row.attempts >= 1);
  assert.deepEqual([await glCount(docNo), await balance("M-BROKER")], [1, 1000]);
});

// ---- refund re-link (application -> member): GL lines and both roll-ups in one transaction
async function refundOnApplication(docNo, appId, amount = 700) {
  // fictional: a refund that paid out an application's credit, before the member number existed
  return journal.postBalancedJournal({
    date: new Date("2026-06-02T00:00:00Z"),
    tenantId: TENANT,
    docType: "Refund",
    docNo,
    memo: "fictional refund",
    lines: [
      { accountCode: "2020", dc: "D", amount, applicationId: appId, periodBucket: "current" },
      { accountCode: "1200", dc: "C", amount },
    ],
  });
}
const credit2020 = async (key) =>
  (await MatBal.find({ tenantId: TENANT, memberId: key, accountCode: "2020" }).lean()).reduce((s, b) => s + b.amount, 0);

test("refund re-link: a crash between its writes leaves the old state whole; the re-run moves it once", async () => {
  const appId = "app-relink-crash";
  await refundOnApplication("TX-RELINK-CRASH", appId);
  assert.deepEqual([await credit2020(`app:${appId}`), await credit2020("M-RELINK-1")], [700, 0]);
  await assert.rejects(
    failingOnce(GL, "updateOne", () => journal.relinkRefundGlFromApplicationToMember({ applicationId: appId, memberId: "M-RELINK-1", tenantId: TENANT })),
    /simulated crash/
  );
  assert.deepEqual([await credit2020(`app:${appId}`), await credit2020("M-RELINK-1")], [700, 0], "balances unchanged");
  const r = await journal.relinkRefundGlFromApplicationToMember({ applicationId: appId, memberId: "M-RELINK-1", tenantId: TENANT });
  assert.equal(r.updated, 1);
  assert.deepEqual([await credit2020(`app:${appId}`), await credit2020("M-RELINK-1")], [0, 700]);
  const again = await journal.relinkRefundGlFromApplicationToMember({ applicationId: appId, memberId: "M-RELINK-1", tenantId: TENANT });
  assert.equal(again.updated, 0);
  assert.deepEqual([await credit2020(`app:${appId}`), await credit2020("M-RELINK-1")], [0, 700]);
});

test("refund re-link: concurrent re-links of one entry move the balance once", async () => {
  const appId = "app-relink-concurrent";
  await refundOnApplication("TX-RELINK-CONCURRENT", appId);
  const results = await Promise.allSettled(
    Array.from({ length: 4 }, () => journal.relinkRefundGlFromApplicationToMember({ applicationId: appId, memberId: "M-RELINK-2", tenantId: TENANT }))
  );
  assert.ok(results.every((x) => x.status === "fulfilled"), JSON.stringify(results.map((x) => x.reason?.message)));
  assert.equal(results.reduce((n, x) => n + x.value.updated, 0), 1);
  assert.deepEqual([await credit2020(`app:${appId}`), await credit2020("M-RELINK-2")], [0, 700]);
});
