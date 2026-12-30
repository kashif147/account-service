// Manual Payment Entry duplicate-submission protection (P0 fix, 2026-12-28), through the REAL app
// router (auth, CRM check, PDP permission, controller) against a REAL throwaway mongod (temp dbpath,
// random localhost port), a fake PDP and a stub profile-service on 127.0.0.1. The database is
// connected with the service's own connectDB and autoIndex off, as in production, so the unique
// idempotency index tested here is the one connectDB creates. Fictional tenants, member and
// batches; no credentials, no broker.
//
//   npm run test:node -- src/tests/manualPaymentDuplicate.test.mjs
//
// Skips (does not fail) when no mongod is on PATH.
//
// Contract: POST /api/batch-details/add-profile/:id requires `idempotencyKey` (8-128 of
// [A-Za-z0-9._:-]) in the JSON body. The key is claimed per tenant (idempotencyRecords, unique
// (tenantId, scope, key)) and stored on the batch payment; the payment is pushed only when no entry
// of the batch carries the key. Same key + same details -> one payment (200, replayed on repeats);
// same key + different details -> 409 IDEMPOTENCY_KEY_REUSED; a new key -> a new payment, even with
// identical details.
import test, { after } from "node:test";
import { seedBatchDetail } from "./helpers/seedBatchDetail.mjs";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import jwt from "jsonwebtoken";

process.env.LOG_ROOT = process.env.LOG_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), "as-dup-"));
process.env.NODE_ENV = "test";
process.env.NOTIFICATION_SERVICE_URL = "";
process.env.JWT_SECRET = "manual-payment-duplicate-test-secret";
delete process.env.AUTH_BYPASS_ENABLED;

const SECRET = process.env.JWT_SECRET;
const TA = "aaaaaaaaaaaaaaaaaaaaaaaa";
const TB = "bbbbbbbbbbbbbbbbbbbbbbbb";
const MEMBER = "B00099";
const PROFILE_ID = "dddddddddddddddddddddddd";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on("error", reject);
  });
}
function readBody(req) {
  return new Promise((resolve) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => resolve(b)); });
}
const decode = (t) => { try { return jwt.verify(String(t || "").replace(/^Bearer /, ""), SECRET); } catch { return null; } };

// fake PDP: permit exactly the permissions the token carries
const pdp = http.createServer(async (req, res) => {
  const body = JSON.parse((await readBody(req)) || "{}");
  const claims = decode(body.token);
  const permit = Boolean(claims && (claims.permissions || []).includes(`${body.resource}:${body.action}`));
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(permit
    ? { success: true, decision: "PERMIT", user: { id: claims.id, tenantId: claims.tenantId, userType: claims.userType, roles: claims.roles || [], permissions: claims.permissions || [] } }
    : { success: false, decision: "DENY", reason: "TEST_PDP_DENY" }));
});
// stub profile-service: one fictional member; `profileDown` makes the lookup fail
let profileDown = false;
const profileSvc = http.createServer(async (req, res) => {
  const asked = JSON.parse((await readBody(req)) || "{}").membershipNumbers || [];
  res.setHeader("content-type", "application/json");
  if (profileDown) { res.statusCode = 503; return res.end("{}"); }
  // only the fictional members exist (in the caller's tenant, as profile-service scopes the lookup)
  const number = asked.length === 0 ? MEMBER : asked.find((n) => n === MEMBER || n === "B00098");
  res.end(JSON.stringify({ data: number ? [{ _id: PROFILE_ID, membershipNumber: number, personalInfo: { forename: "Alex", surname: "Example" }, contactInfo: {}, professionalDetails: {}, preferences: {} }] : [] }));
});
await new Promise((r) => pdp.listen(0, "127.0.0.1", r));
await new Promise((r) => profileSvc.listen(0, "127.0.0.1", r));
process.env.POLICY_SERVICE_URL = `http://127.0.0.1:${pdp.address().port}`;
process.env.PROFILE_SERVICE_URL = `http://127.0.0.1:${profileSvc.address().port}`;

let mongodProc = null;
let mongodDir = null;
async function startThrowawayMongod() {
  if (spawnSync("mongod", ["--version"]).status !== 0) return null;
  mongodDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-dup-mongod-"));
  const port = await freePort();
  mongodProc = spawn("mongod", ["--dbpath", mongodDir, "--port", String(port), "--bind_ip", "127.0.0.1", "--quiet"], { stdio: "ignore" });
  return `mongodb://127.0.0.1:${port}/manual_payment_duplicate_test`;
}
const localDb = await startThrowawayMongod();
const skip = localDb ? false : "no mongod on PATH";

const mongoose = (await import("mongoose")).default;
const { connectDB } = await import("../config/db.js");
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const { default: IdempotencyRecord } = await import("../models/idempotencyRecord.model.js");
const { default: GL } = await import("../models/glTransaction.model.js");
const { ADD_PROFILE_KEY_RELEASE_MS } = await import("../controllers/batch.detail.controller.js");
const { default: MaterializedBalance } = await import("../models/materializedBalance.model.js");
const journal = await import("../controllers/journal.controller.js");
const { ensureTenantChartOfAccounts } = await import("../services/coaProvisioning.service.js");
const { default: app } = await import("../app.js");
// app.js starts the real batch cron (30 s interval) at import; the preload stops it only at teardown. Stop
// it now: these tests drive processing themselves, and a background tick would claim their batches.
(await import("../services/batch.processing.cron.service.js")).stopBatchProcessingCron();
const appServer = app.listen(0, "127.0.0.1");
await new Promise((r) => appServer.once("listening", r));

after(async () => {
  await new Promise((r) => appServer.close(r));
  pdp.close();
  profileSvc.close();
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  if (mongodProc) mongodProc.kill("SIGTERM");
  if (mongodDir) { try { fs.rmSync(mongodDir, { recursive: true, force: true }); } catch { /* mongod still closing */ } }
});

const bearer = (tenantId, permissions = ["accounts.journals:create"], id = "staff-1") =>
  `Bearer ${jwt.sign({ id, sub: id, tenantId, userType: "CRM", roles: ["AM"], permissions }, SECRET, { expiresIn: "1h" })}`;
const CRM_A = bearer(TA);
const CRM_B = bearer(TB);
const NO_CREATE_A = bearer(TA, ["accounts.journals:read"]);
const PORTAL_A = `Bearer ${jwt.sign({ id: "m-1", sub: "m-1", tenantId: TA, userType: "PORTAL", roles: ["MEMBER"], permissions: ["accounts.journals:create"] }, SECRET, { expiresIn: "1h" })}`;

async function post(batchId, body, auth = CRM_A) {
  const res = await fetch(`http://127.0.0.1:${appServer.address().port}/api/batch-details/add-profile/${batchId}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: auth },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, code: json?.code ?? null, replayed: json?.replayed, keyOutcome: json?.keyOutcome, text };
}

let seq = 0;
async function newBatch(tenantId = TA) {
  const ref = `BR-D${++seq}`;
  const b = await seedBatchDetail(BatchDetail, {
    tenantId, type: "deduction", batchDate: new Date("2026-03-01"), paymentDate: new Date("2026-03-01"),
    referenceNumber: ref, description: `Example ${ref}`, createdBy: "staff-1", batchPayments: [],
  });
  return { id: String(b._id), ref };
}
const body = (batch, amountCents, idempotencyKey, extra = {}) => ({
  membershipNumber: MEMBER, memberName: "Alex Example", badgeReferenceNumber: batch.ref, amountCents, idempotencyKey, ...extra,
});
const entries = async (batch, tenantId = TA) =>
  (await BatchDetail.findOne({ _id: batch.id, tenantId }).lean()).batchPayments;
const key = (n) => `test-key-${n}-0000-0000`;

const { processBatchViaJob } = await import("./helpers/processBatchViaJob.mjs");

test.before(async () => {
  if (skip) return;
  for (let i = 0; i < 50; i += 1) {
    try { await connectDB(localDb, { autoIndex: false }); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  await GL.syncIndexes();
  await MaterializedBalance.syncIndexes();
  await ensureTenantChartOfAccounts(TA);
});

test("connectDB creates the unique (tenantId, scope, key) idempotency index with autoIndex off", { skip }, async () => {
  const idx = await IdempotencyRecord.collection.indexes();
  const k = idx.find((i) => JSON.stringify(i.key) === JSON.stringify({ tenantId: 1, scope: 1, key: 1 }));
  assert.ok(k && k.unique === true, JSON.stringify(idx));
});

test("no or malformed idempotencyKey: 400, nothing stored, no key claimed", { skip }, async () => {
  const b = await newBatch();
  for (const k of [undefined, null, "", "short", "has space in key", "a".repeat(129), 12345678, "kéy-with-accent-0001"]) {
    const r = await post(b.id, body(b, 1515, k));
    assert.equal(r.status, 400, `${JSON.stringify(k)}: ${r.text}`);
    assert.equal(r.code, "IDEMPOTENCY_KEY_REQUIRED");
  }
  assert.equal((await entries(b)).length, 0);
  assert.equal(await IdempotencyRecord.countDocuments({ tenantId: TA, "fingerprint.batchDetailId": b.id }), 0);
});

test("without accounts.journals:create: 403, nothing stored, no key claimed", { skip }, async () => {
  const b = await newBatch();
  const r = await post(b.id, body(b, 1515, key("perm")), bearer(TA, ["accounts.journals:read"]));
  assert.equal(r.status, 403, r.text);
  assert.equal((await entries(b)).length, 0);
  assert.equal(await IdempotencyRecord.countDocuments({ tenantId: TA, key: key("perm") }), 0);
});

test("same key twice (a retry after a lost response): one payment; the second is a replay", { skip }, async () => {
  const b = await newBatch();
  const r1 = await post(b.id, body(b, 1515, key("retry")));
  const r2 = await post(b.id, body(b, 1515, key("retry")));
  assert.deepEqual([r1.status, r1.replayed, r2.status, r2.replayed], [200, false, 200, true], r1.text + r2.text);
  const e = await entries(b);
  assert.equal(e.length, 1);
  assert.equal(e[0].fileRow.valueForPeriodSelected, 1515);
  assert.equal(e[0].idempotencyKey, key("retry"));
  const rec = await IdempotencyRecord.findOne({ tenantId: TA, scope: "batch.add-profile", key: key("retry") }).lean();
  assert.equal(rec.status, "completed");
});

test("10 concurrent submissions with one key (double clicks): exactly one payment", { skip }, async () => {
  const b = await newBatch();
  const rs = await Promise.all(Array.from({ length: 10 }, () => post(b.id, body(b, 2020, key("burst")))));
  assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join(","));
  assert.equal(rs.filter((r) => r.replayed === false).length, 1);
  assert.equal((await entries(b)).length, 1);
  assert.equal(await IdempotencyRecord.countDocuments({ tenantId: TA, key: key("burst") }), 1);
});

test("service restart between attempts: the retry with the same key is still a replay", { skip }, async () => {
  const b = await newBatch();
  const r1 = await post(b.id, body(b, 4242, key("restart")));
  // the key lives in the database, not in process memory: reconnect as a restarted service would
  await mongoose.disconnect();
  await connectDB(localDb, { autoIndex: false });
  const r2 = await post(b.id, body(b, 4242, key("restart")));
  assert.deepEqual([r1.status, r1.replayed, r2.status, r2.replayed], [200, false, 200, true], r1.text + r2.text);
  assert.equal((await entries(b)).length, 1);
});

test("same key with different details: 409 IDEMPOTENCY_KEY_REUSED, nothing added", { skip }, async () => {
  const b = await newBatch();
  const other = await newBatch();
  assert.equal((await post(b.id, body(b, 1000, key("reuse")))).status, 200);
  const amount = await post(b.id, body(b, 1001, key("reuse")));
  const member = await post(b.id, body(b, 1000, key("reuse"), { membershipNumber: "B00098" }));
  const batch = await post(other.id, body(other, 1000, key("reuse")));
  assert.deepEqual([amount.status, amount.code, member.status, member.code, batch.status, batch.code],
    [409, "IDEMPOTENCY_KEY_REUSED", 409, "IDEMPOTENCY_KEY_REUSED", 409, "IDEMPOTENCY_KEY_REUSED"]);
  assert.equal((await entries(b)).length, 1);
  assert.equal((await entries(other)).length, 0);
});

// ---- the 409 says what the key was first used for (P0 key retention, 2026-12-28): the CRM keeps an
// uncertain key until a response establishes that key's own outcome.
test("409 for a reused key says whether its earlier payment was added, and what it was", { skip }, async () => {
  const b = await newBatch();
  assert.equal((await post(b.id, body(b, 1200, key("outcome")))).status, 200);
  const r = await post(b.id, body(b, 1300, key("outcome")));
  assert.deepEqual([r.status, r.code, r.keyOutcome], [409, "IDEMPOTENCY_KEY_REUSED", { applied: true, released: false, batchDetailId: b.id, membershipNumber: MEMBER, amountCents: 1200 }], r.text);
  assert.equal((await entries(b)).length, 1);
});

const rawPending = (b, k, amountCents, ageMs) => IdempotencyRecord.collection.insertOne({
  tenantId: TA, scope: "batch.add-profile", key: k, status: "pending", createdBy: "staff-1",
  fingerprint: { batchDetailId: b.id, membershipNumber: MEMBER, amountCents },
  createdAt: new Date(Date.now() - ageMs), updatedAt: new Date(Date.now() - ageMs),
});

test("a key claimed moments ago whose payment is not added yet: other details get 409 applied:false, nothing added or rebound", { skip }, async () => {
  const b = await newBatch();
  await rawPending(b, key("young"), 1400, 5 * 1000);
  const r = await post(b.id, body(b, 1500, key("young")));
  assert.deepEqual([r.status, r.code, r.keyOutcome?.applied, r.keyOutcome?.amountCents], [409, "IDEMPOTENCY_KEY_REUSED", false, 1400], r.text);
  assert.equal((await entries(b)).length, 0);
  assert.equal((await IdempotencyRecord.findOne({ tenantId: TA, key: key("young") }).lean()).fingerprint.amountCents, 1400);
});

test("a stalled claim (never added, older than the release time) is released for good: 409 released, nothing added; the key never adds again", { skip }, async () => {
  const b = await newBatch();
  await rawPending(b, key("stale"), 1600, ADD_PROFILE_KEY_RELEASE_MS + 60 * 1000);
  const r1 = await post(b.id, body(b, 1700, key("stale")));
  assert.deepEqual([r1.status, r1.keyOutcome?.applied, r1.keyOutcome?.released], [409, false, true], r1.text);
  // the original details (a late retry of the stalled request) and any other details: refused
  const r2 = await post(b.id, body(b, 1600, key("stale")));
  const r3 = await post(b.id, body(b, 1800, key("stale")));
  assert.deepEqual([r2.status, r2.keyOutcome?.released, r3.status, r3.keyOutcome?.released], [409, true, 409, true], r2.text + r3.text);
  assert.equal((await entries(b)).length, 0);
  // a new key adds the payment
  assert.equal((await post(b.id, body(b, 1700, key("stale-new")))).status, 200);
  assert.equal((await entries(b)).length, 1);
});

test("the original request, only slow, adds its payment after the key was released: the payment is taken back out, both answers say not added", { skip }, async () => {
  const b = await newBatch();
  const k = key("slow");
  const original = BatchDetail.updateOne.bind(BatchDetail);
  let other = null;
  BatchDetail.updateOne = async function (filter, update, ...rest) {
    if (update?.$push?.batchPayments?.idempotencyKey === k && !other) {
      // the original request stalls here, between its claim and its push, past the release time;
      // meanwhile a submission with other details releases the key
      await IdempotencyRecord.collection.updateOne({ tenantId: TA, key: k }, { $set: { updatedAt: new Date(Date.now() - ADD_PROFILE_KEY_RELEASE_MS - 1000) } });
      other = await post(b.id, body(b, 2200, k));
    }
    return original(filter, update, ...rest);
  };
  let slow;
  try {
    slow = await post(b.id, body(b, 2100, k));
  } finally {
    BatchDetail.updateOne = original;
  }
  assert.deepEqual([other.status, other.keyOutcome?.released], [409, true], other.text);
  assert.deepEqual([slow.status, slow.keyOutcome?.applied, slow.keyOutcome?.released], [409, false, true], slow.text);
  assert.equal((await entries(b)).length, 0);
  assert.equal((await IdempotencyRecord.findOne({ tenantId: TA, key: k }).lean()).status, "released");
});

test("several requests releasing one stalled key at once: one release, all answer not added, nothing added", { skip }, async () => {
  const b = await newBatch();
  await rawPending(b, key("race"), 2300, ADD_PROFILE_KEY_RELEASE_MS + 60 * 1000);
  const rs = await Promise.all([2400, 2500, 2600, 2300, 2700].map((c) => post(b.id, body(b, c, key("race")))));
  // 2300 is the original details: a retry that continues the claim may win the race and add it once;
  // otherwise every answer is "released"
  const added = rs.filter((r) => r.status === 200);
  assert.ok(added.length <= 1, rs.map((r) => r.text).join("\n"));
  assert.ok(rs.every((r) => r.status === 200 || (r.status === 409 && (r.keyOutcome?.released || r.keyOutcome?.applied))), rs.map((r) => r.text).join("\n"));
  const e = await entries(b);
  assert.equal(e.length, added.length);
  if (added.length) assert.deepEqual(e.map((x) => x.fileRow.valueForPeriodSelected), [2300]);
});

test("a completed payment keeps its protection for good: release never applies; any reuse is 409 applied", { skip }, async () => {
  const b = await newBatch();
  assert.equal((await post(b.id, body(b, 2800, key("forever")))).status, 200);
  await IdempotencyRecord.collection.updateOne({ tenantId: TA, key: key("forever") }, { $set: { updatedAt: new Date(Date.now() - 365 * 24 * 3600 * 1000) } });
  const r1 = await post(b.id, body(b, 2900, key("forever")));
  const r2 = await post(b.id, body(b, 2800, key("forever")));
  assert.deepEqual([r1.status, r1.keyOutcome?.applied, r2.status, r2.replayed], [409, true, 200, true], r1.text + r2.text);
  assert.equal((await IdempotencyRecord.findOne({ tenantId: TA, key: key("forever") }).lean()).status, "completed");
  assert.equal((await entries(b)).length, 1);
});

test("earlier details are revealed only within the tenant, to callers allowed to add payments", { skip }, async () => {
  const a = await newBatch(TA);
  assert.equal((await post(a.id, body(a, 3000, key("reveal")))).status, 200);
  // another tenant with the same key: its own, separate claim; nothing about tenant A is returned
  const bb = await newBatch(TB);
  const rb = await post(bb.id, body(bb, 3100, key("reveal")), CRM_B);
  assert.deepEqual([rb.status, rb.keyOutcome], [200, undefined], rb.text);
  const rb2 = await post(bb.id, body(bb, 3200, key("reveal")), CRM_B);
  assert.deepEqual([rb2.status, rb2.keyOutcome?.amountCents, rb2.keyOutcome?.batchDetailId], [409, 3100, bb.id], rb2.text);
  // without accounts.journals:create, or as a portal member: refused before any lookup
  for (const auth of [NO_CREATE_A, PORTAL_A]) {
    const r = await post(a.id, body(a, 3300, key("reveal")), auth);
    assert.equal(r.status, 403, r.text);
    assert.equal(r.keyOutcome, undefined);
  }
});

test("an added payment's key is never released, however old: 409 applied:true", { skip }, async () => {
  const b = await newBatch();
  assert.equal((await post(b.id, body(b, 1800, key("old")))).status, 200);
  await IdempotencyRecord.collection.updateOne({ tenantId: TA, key: key("old") }, { $set: { status: "pending", updatedAt: new Date(Date.now() - 24 * 3600 * 1000) } });
  const r = await post(b.id, body(b, 1900, key("old")));
  assert.deepEqual([r.status, r.keyOutcome?.applied, r.keyOutcome?.amountCents], [409, true, 1800], r.text);
  assert.equal((await entries(b)).length, 1);
});

// Option C (owner, 2026-12-29): the second identical payment is warned about first, then added once
// confirmed; legitimate separate payments stay possible
test("two separate payments with identical details (new key each): the second is warned about, then added when confirmed", { skip }, async () => {
  const b = await newBatch();
  const r1 = await post(b.id, body(b, 32600, key("sep-1")));
  const warned = await post(b.id, body(b, 32600, key("sep-2")));
  assert.deepEqual([warned.status, warned.code], [409, "POSSIBLE_DUPLICATE"], warned.text);
  const r2 = await post(b.id, body(b, 32600, key("sep-2"), { confirmPossibleDuplicate: true }));
  assert.deepEqual([r1.status, r1.replayed, r2.status, r2.replayed], [200, false, 200, false]);
  const e = await entries(b);
  assert.deepEqual(e.map((x) => [x.membershipNumber, x.fileRow.valueForPeriodSelected]), [[MEMBER, 32600], [MEMBER, 32600]]);
});

test("keys are tenant-scoped: the same key in another tenant is a separate payment", { skip }, async () => {
  const a = await newBatch(TA);
  const b = await newBatch(TB);
  const ra = await post(a.id, body(a, 500, key("tenant")));
  const rb = await post(b.id, body(b, 500, key("tenant")), CRM_B);
  assert.deepEqual([ra.status, ra.replayed, rb.status, rb.replayed], [200, false, 200, false], ra.text + rb.text);
  assert.equal((await entries(a, TA)).length, 1);
  assert.equal((await entries(b, TB)).length, 1);
  assert.equal(await IdempotencyRecord.countDocuments({ key: key("tenant") }), 2);
  // tenant B cannot add to tenant A's batch, with or without A's key
  const cross = await post(a.id, body(a, 500, key("tenant")), CRM_B);
  assert.equal(cross.status, 404, cross.text);
  assert.equal((await entries(a, TA)).length, 1);
});

test("failure recovery: a failed member lookup stores and claims nothing; the retry with the same key adds once", { skip }, async () => {
  const b = await newBatch();
  profileDown = true;
  const r1 = await post(b.id, body(b, 777, key("recover")));
  profileDown = false;
  assert.notEqual(r1.status, 200, r1.text);
  assert.equal((await entries(b)).length, 0);
  // the member lookup runs before the key is claimed, so nothing is recorded for a failed lookup
  assert.equal(await IdempotencyRecord.countDocuments({ tenantId: TA, key: key("recover") }), 0);
  const r2 = await post(b.id, body(b, 777, key("recover")));
  const r3 = await post(b.id, body(b, 777, key("recover")));
  assert.deepEqual([r2.status, r2.replayed, r3.status, r3.replayed], [200, false, 200, true]);
  assert.equal((await entries(b)).length, 1);
});

test("crash recovery: a key claimed without its payment (pending) completes on retry, once", { skip }, async () => {
  const b = await newBatch();
  await IdempotencyRecord.create({ tenantId: TA, scope: "batch.add-profile", key: key("crash"), fingerprint: { batchDetailId: b.id, membershipNumber: MEMBER, amountCents: 999 } });
  const r = await post(b.id, body(b, 999, key("crash")));
  assert.deepEqual([r.status, r.replayed], [200, false], r.text);
  assert.equal((await entries(b)).length, 1);
  assert.equal((await IdempotencyRecord.findOne({ tenantId: TA, key: key("crash") }).lean()).status, "completed");
});

test("retried submission, then batch processing: ledger and member balance posted once", { skip }, async () => {
  const b = await newBatch();
  await post(b.id, body(b, 1515, key("ledger")));
  await post(b.id, body(b, 1515, key("ledger")));
  await Promise.all([post(b.id, body(b, 1515, key("ledger"))), post(b.id, body(b, 1515, key("ledger")))]);
  const e = await entries(b);
  assert.equal(e.length, 1);
  const credit = async () => (await MaterializedBalance.find({ tenantId: TA, memberId: MEMBER, accountCode: "2020" }).lean()).reduce((s, x) => s + x.amount, 0);
  const before = await credit();
  const out = await processBatchViaJob(BatchDetail, b.id, TA);
  assert.equal(out.success, true, JSON.stringify(out));
  assert.equal(out.failed, 0, JSON.stringify(out.errors));
  const txns = await GL.find({ tenantId: TA, docNo: { $in: out.results.map((x) => x.docNo) } }).lean();
  const lines = txns.flatMap((t) => t.entries);
  const sum = (dc) => lines.filter((l) => l.dc === dc).reduce((s, l) => s + l.amount, 0);
  assert.deepEqual([txns.length, sum("D"), sum("C"), (await credit()) - before], [1, 1515, 1515, -1515]);
});

// ---- Option B (owner, 2026-12-29): the drawer can show a batch's recent Manual Payment entries
const ADD_READ_A = bearer(TA, ["accounts.journals:create", "accounts.journals:read"]);
async function getJson(path, auth = ADD_READ_A) {
  const res = await fetch(`http://127.0.0.1:${appServer.address().port}/api/batch-details${path}`, { headers: { authorization: auth } });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}

test("recent Manual Payment entries: newest first, who and when, never the key; file rows left out", { skip }, async () => {
  const b = await newBatch();
  // a file row (no key) and a Manual Payment entry added before this change (no addedAt)
  await BatchDetail.updateOne({ _id: b.id, tenantId: TA }, { $push: { batchPayments: { $each: [
    { profileId: PROFILE_ID, membershipNumber: "B00001", fileRow: { valueForPeriodSelected: 999 } },
    { profileId: PROFILE_ID, membershipNumber: "B00002", idempotencyKey: key("old-entry"), fileRow: { fullName: "Old Example", valueForPeriodSelected: 500 } },
  ] } } });
  assert.equal((await post(b.id, body(b, 1100, key("recent-1")), ADD_READ_A)).status, 200);
  assert.equal((await post(b.id, body(b, 1200, key("recent-2")), bearer(TA, ["accounts.journals:create"], "staff-2"))).status, 200);
  const r = await getJson(`/${b.id}/recent-manual-payments`);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.data.map((e) => [e.amountCents, e.addedByMe]), [[1200, false], [1100, true], [500, false]]);
  assert.equal(r.json.totalManualPayments, 3);
  assert.equal(r.json.data[2].addedAt, null);
  assert.ok(r.json.data[0].addedAt && r.json.data[1].addedAt);
  assert.deepEqual(Object.keys(r.json.data[0]).sort(), ["addedAt", "addedBy", "addedByMe", "amountCents", "memberName", "membershipNumber"]);
  assert.ok(!r.text.includes("test-key-"), "keys are never returned");
  const stored = (await entries(b)).filter((p) => p.addedAt);
  assert.deepEqual(stored.map((p) => p.addedBy).sort(), ["staff-1", "staff-2"]);
  const one = await getJson(`/${b.id}/recent-manual-payments?limit=1`);
  assert.deepEqual(one.json.data.map((e) => e.amountCents), [1200]);
});

test("recent Manual Payment entries are tenant-scoped and need accounts.journals:read as a CRM user", { skip }, async () => {
  const b = await newBatch();
  assert.equal((await post(b.id, body(b, 1300, key("recent-scope")), ADD_READ_A)).status, 200);
  assert.equal((await getJson(`/${b.id}/recent-manual-payments`, bearer(TB, ["accounts.journals:read"]))).status, 404);
  assert.equal((await getJson(`/${b.id}/recent-manual-payments`, CRM_A)).status, 403); // create only, no read
  assert.equal((await getJson(`/${b.id}/recent-manual-payments`, PORTAL_A)).status, 403);
  assert.equal((await getJson(`/not-an-id/recent-manual-payments`)).status, 404);
});

test("batch list: mine=1 lists only the caller's batches, summary=1 leaves out payment rows and keys", { skip }, async () => {
  const mineBatch = await newBatch();
  await BatchDetail.updateOne({ _id: mineBatch.id, tenantId: TA }, { $set: { createdBy: "staff-9", idempotencyKey: key("list-mine") } });
  assert.equal((await post(mineBatch.id, body(mineBatch, 1400, key("list-entry")), ADD_READ_A)).status, 200);
  const r = await getJson("/?mine=1&summary=1&limit=5", bearer(TA, ["accounts.journals:read"], "staff-9"));
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.data.map((x) => String(x._id)), [mineBatch.id]);
  assert.equal(r.json.data[0].batchPayments, undefined);
  assert.equal(r.json.data[0].batchExceptions, undefined);
  assert.ok(!r.text.includes("test-key-"));
  const full = await getJson("/?limit=500", bearer(TA, ["accounts.journals:read"], "staff-9"));
  assert.ok(full.json.data.length > 1, "without mine=1 the list is unchanged");
  assert.ok(full.json.data.some((x) => Array.isArray(x.batchPayments) && x.batchPayments.length));
});

// ---- Option C (owner, 2026-12-29): a possible duplicate is warned about, never refused
test("possible duplicate: same member and amount in the batch, new key: 409 with what was recorded; nothing added, no key claimed", { skip }, async () => {
  const b = await newBatch();
  assert.equal((await post(b.id, body(b, 4100, key("pd-first")), ADD_READ_A)).status, 200);
  const claimsBefore = await IdempotencyRecord.countDocuments({ tenantId: TA });
  const r = await post(b.id, body(b, 4100, key("pd-second")), ADD_READ_A);
  assert.deepEqual([r.status, r.code], [409, "POSSIBLE_DUPLICATE"], r.text);
  const d = JSON.parse(r.text).possibleDuplicate;
  assert.deepEqual([d.kind, d.count, d.membershipNumber, d.amountCents, d.addedByMe], ["manualPayment", 1, MEMBER, 4100, true]);
  assert.ok(d.addedAt);
  assert.ok(!r.text.includes("test-key-"), "keys are never returned");
  assert.equal((await entries(b)).length, 1);
  assert.equal(await IdempotencyRecord.countDocuments({ tenantId: TA }), claimsBefore);
  // confirmed: added; a retry of the confirmed request replays it
  const ok = await post(b.id, body(b, 4100, key("pd-second"), { confirmPossibleDuplicate: true }), ADD_READ_A);
  assert.deepEqual([ok.status, ok.replayed], [200, false], ok.text);
  const again = await post(b.id, body(b, 4100, key("pd-second"), { confirmPossibleDuplicate: true }), ADD_READ_A);
  assert.deepEqual([again.status, again.replayed], [200, true], again.text);
  assert.equal((await entries(b)).length, 2);
});

test("no warning for a retry with a known key, another amount, another member, another batch or a file row", { skip }, async () => {
  const b = await newBatch();
  const other = await newBatch();
  assert.equal((await post(b.id, body(b, 4200, key("pdn-1")))).status, 200);
  // the same key again (a retry after an uncertain outcome): a replay, not a warning
  const retry = await post(b.id, body(b, 4200, key("pdn-1")));
  assert.deepEqual([retry.status, retry.replayed], [200, true], retry.text);
  assert.equal((await post(b.id, body(b, 4201, key("pdn-2")))).status, 200);
  assert.equal((await post(b.id, body(b, 4200, key("pdn-3"), { membershipNumber: "B00098" }))).status, 200);
  assert.equal((await post(other.id, body(other, 4200, key("pdn-4")))).status, 200);
  // a file row for the same member and amount is not a Manual Payment entry: no warning
  const withRow = await newBatch();
  await BatchDetail.updateOne({ _id: withRow.id, tenantId: TA }, { $push: { batchPayments: { profileId: PROFILE_ID, membershipNumber: MEMBER, fileRow: { valueForPeriodSelected: 4200 } } } });
  assert.equal((await post(withRow.id, body(withRow, 4200, key("pdn-5")))).status, 200);
});

test("the warning only reports another tenant's nothing: tenant B's identical payment is not a possible duplicate in A", { skip }, async () => {
  const a = await newBatch(TA);
  const bb = await newBatch(TB);
  assert.equal((await post(bb.id, body(bb, 4300, key("pdt-b")), CRM_B)).status, 200);
  assert.equal((await post(a.id, body(a, 4300, key("pdt-a")))).status, 200);
});

// ---- P1 (owner, 2026-12-28): the API validates on its own; invalid requests create nothing
const financialCounts = async () => ({
  records: await IdempotencyRecord.countDocuments({ tenantId: TA }),
  entries: (await BatchDetail.find({ tenantId: TA }).lean()).reduce((n, b) => n + (b.batchPayments || []).length, 0),
  gl: await GL.countDocuments({ tenantId: TA }),
});

test("invalid requests sent straight to the API create no payment, no key claim and no ledger entry", { skip }, async () => {
  const b = await newBatch();
  const otherTenant = await newBatch(TB);
  const before = await financialCounts();
  const cases = [
    ["no member", body(b, 1000, key("v1"), { membershipNumber: "" }), CRM_A, b.id, 400],
    ["unknown member", body(b, 1000, key("v2"), { membershipNumber: "B99999" }), CRM_A, b.id, 404],
    ["no batch reference", body(b, 1000, key("v3"), { badgeReferenceNumber: "" }), CRM_A, b.id, 400],
    ["another batch's reference", body(b, 1000, key("v4"), { badgeReferenceNumber: "BR-OTHER" }), CRM_A, b.id, 400],
    ["another tenant's batch", body(otherTenant, 1000, key("v5")), CRM_A, otherTenant.id, 404],
    ["no such batch", body(b, 1000, key("v6")), CRM_A, "64b0000000000000000000ff", 404],
    ["zero", body(b, 0, key("v7")), CRM_A, b.id, 400],
    ["fractional cents", body(b, 10.5, key("v8")), CRM_A, b.id, 400],
    ["above the limit", body(b, 100001, key("v9")), CRM_A, b.id, 400],
    ["euros in amount", { ...body(b, undefined, key("v10")), amount: 10 }, CRM_A, b.id, 400],
    ["no permission", body(b, 1000, key("v11")), NO_CREATE_A, b.id, 403],
    ["portal member", body(b, 1000, key("v12")), PORTAL_A, b.id, 403],
  ];
  for (const [label, payload, auth, batchId, status] of cases) {
    const r = await post(batchId, payload, auth);
    assert.equal(r.status, status, `${label}: ${r.text}`);
  }
  assert.deepEqual(await financialCounts(), before);
});

// "failed": processing failed part-way; the CRM offers Add Members only while pending, as here
for (const status of ["queued", "processing", "processing_in_progress", "processed", "Processed", "failed"]) {
  test(`a batch that is ${status}: 409 BATCH_NOT_PENDING, nothing added, the key retired (definitive for the CRM)`, { skip }, async () => {
    const b = await newBatch();
    await BatchDetail.updateOne({ _id: b.id, tenantId: TA }, { $set: { batchStatus: status } });
    const r = await post(b.id, body(b, 1100, key(`np-${status}`)));
    assert.deepEqual([r.status, r.code, r.keyOutcome?.applied, r.keyOutcome?.released], [409, "BATCH_NOT_PENDING", false, true], r.text);
    assert.equal((await entries(b)).length, 0);
    const again = await post(b.id, body(b, 1100, key(`np-${status}`)));
    assert.deepEqual([again.status, again.keyOutcome?.released], [409, true], again.text);
    assert.equal((await entries(b)).length, 0);
  });
}

test("pending in another case or spacing, or a batch stored without a status, still takes a payment", { skip }, async () => {
  for (const [n, update] of [[1, { $set: { batchStatus: " Pending " } }], [2, { $unset: { batchStatus: 1 } }]]) {
    const b = await newBatch();
    await BatchDetail.collection.updateOne({ _id: new mongoose.Types.ObjectId(b.id) }, update);
    const r = await post(b.id, body(b, 1200, key(`pend-${n}`)));
    assert.equal(r.status, 200, r.text);
    assert.equal((await entries(b)).length, 1);
  }
});

test("a payment added while pending, retried after the batch was queued: replayed (200), not refused, not added twice", { skip }, async () => {
  const b = await newBatch();
  assert.equal((await post(b.id, body(b, 1300, key("queued-retry")))).status, 200);
  await BatchDetail.updateOne({ _id: b.id, tenantId: TA }, { $set: { batchStatus: "queued" } });
  const r = await post(b.id, body(b, 1300, key("queued-retry")));
  assert.deepEqual([r.status, r.replayed], [200, true], r.text);
  assert.equal((await entries(b)).length, 1);
});

// Owner condition on Option C (2026-12-29): confirming a possible duplicate never bypasses the
// idempotency protections. A confirmed request is still bound to its key: repeats replay, the key with
// other details is still 409, a retired key stays retired, and concurrent confirmed repeats add once.
test("confirmation does not bypass idempotency: confirmed repeats of one key add once; the key with other details is still 409", { skip }, async () => {
  const b = await newBatch();
  assert.equal((await post(b.id, body(b, 2700, key("cb-first")))).status, 200);
  const confirm = { confirmPossibleDuplicate: true };
  const rs = await Promise.all([1, 2, 3, 4].map(() => post(b.id, body(b, 2700, key("cb-second"), confirm))));
  assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.text).join("\n"));
  assert.equal(rs.filter((r) => r.replayed === false).length, 1, "added once, the others replay");
  assert.equal((await entries(b)).length, 2);
  // the same key with another amount, confirmed or not: 409 IDEMPOTENCY_KEY_REUSED, nothing added
  for (const extra of [confirm, {}]) {
    const r = await post(b.id, body(b, 2800, key("cb-second"), extra));
    assert.deepEqual([r.status, r.code], [409, "IDEMPOTENCY_KEY_REUSED"], r.text);
  }
  // a known key is answered by its record before any warning, confirmed or not
  const again = await post(b.id, body(b, 2700, key("cb-first")));
  assert.deepEqual([again.status, again.replayed], [200, true], again.text);
  assert.equal((await entries(b)).length, 2);
});

test("confirmation does not revive a retired key: a released key stays 409 released when confirmed, original details too", { skip }, async () => {
  const b = await newBatch();
  // an identical payment is already in the batch, so these requests would be warned about without confirmation
  assert.equal((await post(b.id, body(b, 1600, key("cr-other")))).status, 200);
  await rawPending(b, key("cr-stale"), 1600, ADD_PROFILE_KEY_RELEASE_MS + 60 * 1000);
  const confirm = { confirmPossibleDuplicate: true };
  const r1 = await post(b.id, body(b, 1700, key("cr-stale"), confirm));
  assert.deepEqual([r1.status, r1.keyOutcome?.released], [409, true], r1.text);
  const r2 = await post(b.id, body(b, 1600, key("cr-stale"), confirm));
  assert.deepEqual([r2.status, r2.keyOutcome?.released], [409, true], r2.text);
  assert.equal((await entries(b)).length, 1, "only the earlier, separate payment");
});
