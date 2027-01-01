// Create Batch Payment duplicate-submission protection (P0 fix, 2026-12-28), through the REAL app
// router (auth, CRM check, PDP permission, multer upload, controller) against a REAL throwaway
// mongod (temp dbpath, random localhost port), a fake PDP and a stub profile-service on 127.0.0.1.
// Connected with the service's own connectDB and autoIndex off, as in production, so the partial
// unique index tested here is the one connectDB creates. Requests are real multipart uploads, as the
// CRM sends them. Fictional tenants, member, batches and files; no credentials, no broker.
//
//   npm run test:node -- src/tests/batchCreateDuplicate.test.mjs
//
// Skips (does not fail) when no mongod is on PATH.
//
// Contract: POST /api/batch-details (and the legacy /api/create-batch, same handler) requires
// `idempotencyKey` (8-128 of [A-Za-z0-9._:-]) in the multipart body. The batch stores the key and a
// fingerprint of the fields and file content; batchdetails has a unique {tenantId, idempotencyKey}
// index for string keys. Same key + same request -> one batch (201, then 200 replayed with the same
// batch, file processed once); same key + anything different (fields or file) -> 409
// IDEMPOTENCY_KEY_REUSED; a new key -> a new batch, even with identical details.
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

process.env.LOG_ROOT = process.env.LOG_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), "as-bdup-"));
process.env.NODE_ENV = "test";
process.env.NOTIFICATION_SERVICE_URL = "";
process.env.JWT_SECRET = "batch-create-duplicate-test-secret";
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
const profileSvc = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (profileDown) { res.statusCode = 503; return res.end("{}"); }
    res.end(JSON.stringify({ data: [{ _id: PROFILE_ID, membershipNumber: MEMBER, personalInfo: { forename: "Alex", surname: "Example" }, contactInfo: {}, professionalDetails: {}, preferences: {} }] }));
  });
});
await new Promise((r) => pdp.listen(0, "127.0.0.1", r));
await new Promise((r) => profileSvc.listen(0, "127.0.0.1", r));
process.env.POLICY_SERVICE_URL = `http://127.0.0.1:${pdp.address().port}`;
process.env.PROFILE_SERVICE_URL = `http://127.0.0.1:${profileSvc.address().port}`;

let mongodProc = null;
let mongodDir = null;
async function startThrowawayMongod() {
  if (spawnSync("mongod", ["--version"]).status !== 0) return null;
  mongodDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-bdup-mongod-"));
  const port = await freePort();
  mongodProc = spawn("mongod", ["--dbpath", mongodDir, "--port", String(port), "--bind_ip", "127.0.0.1", "--quiet"], { stdio: "ignore" });
  return `mongodb://127.0.0.1:${port}/batch_create_duplicate_test`;
}
const localDb = await startThrowawayMongod();
const skip = localDb ? false : "no mongod on PATH";

const mongoose = (await import("mongoose")).default;
const { connectDB } = await import("../config/db.js");
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const XLSX = (await import("xlsx")).default;
const { default: GL } = await import("../models/glTransaction.model.js");
const { default: MaterializedBalance } = await import("../models/materializedBalance.model.js");
const journal = await import("../controllers/journal.controller.js");
const { default: OutboxEvent } = await import("../models/outboxEvent.model.js");
const { default: BatchPaymentPosting } = await import("../models/batchPaymentPosting.model.js");
// Ledger invariant (permanent posting protection): tenant A's member balances, recomputed from every GL
// entry, equal the stored materialized balances (zero rows ignored).
async function assertLedgerMatchesBalances() {
  const expected = new Map();
  for (const t of await GL.find({ tenantId: TA }).lean()) {
    const { totals } = journal.rollupMemberBalances({ date: t.date, entries: t.entries });
    for (const [k, v] of totals) expected.set(k, (expected.get(k) || 0) + v);
  }
  const actual = new Map();
  for (const b of await MaterializedBalance.find({ tenantId: TA }).lean()) {
    const k = `${b.memberId}|${b.accountCode}|${b.bucket}|${b.year}|${b.ledgerDomain || "membership"}`;
    actual.set(k, (actual.get(k) || 0) + b.amount);
  }
  const nonZero = (m) => new Map([...m].filter(([, v]) => v !== 0));
  assert.deepEqual(nonZero(actual), nonZero(expected), "member balances differ from the ledger");
}
const { ensureTenantChartOfAccounts } = await import("../services/coaProvisioning.service.js");
const { BATCH_IMPORT_STALE_MS } = await import("../controllers/batch.detail.controller.js");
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

const port = () => appServer.address().port;

function xlsxFile(rows) {
  const ws = XLSX.utils.aoa_to_sheet([["Membership No", "Last Name", "First Name", "Full Name", "Value"], ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}
const fields = (extra = {}) => ({
  type: "deduction", batchDate: "2026-03-01", paymentDate: "2026-03-05", referenceNumber: "BR-EXAMPLE-1",
  workLocation: "Example Hospital", description: "Example batch", comments: "", ...extra,
});
async function create(f, { file = null, auth = CRM_A, route = "/api/batch-details" } = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(f)) if (v !== undefined) fd.append(k, v);
  if (file) fd.append("file", new Blob([file]), "example.xlsx");
  const res = await fetch(`http://127.0.0.1:${port()}${route}`, { method: "POST", headers: { authorization: auth }, body: fd });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, code: json?.code ?? null, replayed: json?.replayed, keyOutcome: json?.keyOutcome, resumed: json?.fileImportResumed ?? false, message: json?.message, id: json?.data?._id ?? null, data: json?.data, text };
}
const count = (tenantId = TA, extra = {}) => BatchDetail.countDocuments({ tenantId, ...extra });
const key = (n) => `batch-key-${n}-0000-0000`;

test.before(async () => {
  if (skip) return;
  for (let i = 0; i < 50; i += 1) {
    try { await connectDB(localDb, { autoIndex: false }); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  await GL.syncIndexes();
  await MaterializedBalance.syncIndexes();
  await ensureTenantChartOfAccounts(TA);
});

const { processBatchViaJob } = await import("./helpers/processBatchViaJob.mjs");

test("connectDB creates the partial unique {tenantId, idempotencyKey} index on batchdetails", { skip }, async () => {
  const idx = await BatchDetail.collection.indexes();
  const i = idx.find((x) => JSON.stringify(x.key) === JSON.stringify({ tenantId: 1, idempotencyKey: 1 }));
  assert.ok(i, JSON.stringify(idx));
  assert.equal(i.unique, true);
  assert.deepEqual(i.partialFilterExpression, { idempotencyKey: { $type: "string" } });
});

test("a missing or malformed key: 400 IDEMPOTENCY_KEY_REQUIRED and no batch", { skip }, async () => {
  const before = await count();
  for (const k of [undefined, "", "short", "has space 0001", "x".repeat(129)]) {
    const r = await create(fields({ idempotencyKey: k, referenceNumber: "BR-NOKEY" }));
    assert.deepEqual([r.status, r.code], [400, "IDEMPOTENCY_KEY_REQUIRED"], `${k}: ${r.text}`);
  }
  // only the body counts: a key in the query string is not read
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields({ referenceNumber: "BR-QUERYKEY" }))) fd.append(k, v);
  const q = await fetch(`http://127.0.0.1:${port()}/api/batch-details?idempotencyKey=${key("query")}`, { method: "POST", headers: { authorization: CRM_A }, body: fd });
  assert.equal(q.status, 400);
  assert.equal(await count(), before);
});

test("the legacy /api/create-batch route (same handler) is protected the same way", { skip }, async () => {
  const none = await create(fields({ referenceNumber: "BR-LEGACY" }), { route: "/api/create-batch" });
  assert.deepEqual([none.status, none.code], [400, "IDEMPOTENCY_KEY_REQUIRED"], none.text);
  const a = await create(fields({ referenceNumber: "BR-LEGACY", idempotencyKey: key("legacy") }), { route: "/api/create-batch" });
  const b = await create(fields({ referenceNumber: "BR-LEGACY", idempotencyKey: key("legacy") }), { route: "/api/create-batch" });
  assert.deepEqual([a.status, b.status, b.replayed, b.id], [201, 200, true, a.id], a.text + b.text);
  assert.equal(await count(TA, { referenceNumber: "BR-LEGACY" }), 1);
});

test("no permission or a PORTAL caller: 403 and no batch", { skip }, async () => {
  const before = await count();
  const r1 = await create(fields({ idempotencyKey: key("perm") }), { auth: bearer(TA, ["accounts.journals:read"]) });
  const portal = `Bearer ${jwt.sign({ id: "m-1", sub: "m-1", tenantId: TA, userType: "PORTAL", roles: ["MEMBER"], permissions: ["accounts.journals:create"] }, SECRET, { expiresIn: "1h" })}`;
  const r2 = await create(fields({ idempotencyKey: key("perm") }), { auth: portal });
  assert.deepEqual([r1.status, r2.status], [403, 403]);
  assert.equal(await count(), before);
});

test("the same key twice (retry after a lost response): one batch, the repeat returns it", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-RETRY", idempotencyKey: key("retry") });
  const r1 = await create(f);
  const r2 = await create(f);
  assert.deepEqual([r1.status, r1.replayed, r2.status, r2.replayed], [201, false, 200, true], r1.text + r2.text);
  assert.equal(r2.id, r1.id);
  assert.equal(r2.data.referenceNumber, "BR-RETRY");
  assert.equal(await count(TA, { referenceNumber: "BR-RETRY" }), 1);
});

test("10 concurrent submissions with one key: exactly one batch, every answer names it", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-CONC", idempotencyKey: key("conc") });
  const rs = await Promise.all(Array.from({ length: 10 }, () => create(f)));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 200, 200, 201], rs.map((r) => r.text).join("\n"));
  assert.equal(new Set(rs.map((r) => r.id)).size, 1);
  assert.equal(await count(TA, { referenceNumber: "BR-CONC" }), 1);
});

test("the same key with other details or another file: 409 IDEMPOTENCY_KEY_REUSED, nothing created", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-REUSE", idempotencyKey: key("reuse") });
  const file = xlsxFile([[MEMBER, "Example", "Alex", "Alex Example", 15.15]]);
  assert.equal((await create(f, { file })).status, 201);
  for (const [label, g, other] of [
    ["reference", { referenceNumber: "BR-REUSE-2" }, file],
    ["type", { type: "Standing Order", workLocation: "Example Bank" }, file],
    ["payment date", { paymentDate: "2026-03-06" }, file],
    ["description", { description: "Other" }, file],
    ["file content", {}, xlsxFile([[MEMBER, "Example", "Alex", "Alex Example", 15.16]])],
    ["no file", {}, null],
  ]) {
    const r = await create({ ...f, ...g }, { file: other });
    assert.deepEqual([r.status, r.code], [409, "IDEMPOTENCY_KEY_REUSED"], `${label}: ${r.text}`);
  }
  assert.equal(await count(TA, { idempotencyKey: key("reuse") }), 1);
  assert.equal(await count(TA, { referenceNumber: "BR-REUSE-2" }), 0);
});

// Option C (owner, 2026-12-29): the second identical batch is warned about first, then created once
// confirmed; legitimate separate batches stay possible
test("separate batches with identical details (new keys): the second is warned about, then created when confirmed", { skip }, async () => {
  const a = await create(fields({ referenceNumber: "BR-TWIN", idempotencyKey: key("twin-1") }));
  const warned = await create(fields({ referenceNumber: "BR-TWIN", idempotencyKey: key("twin-2") }));
  assert.deepEqual([warned.status, warned.code], [409, "POSSIBLE_DUPLICATE"], warned.text);
  assert.equal(await count(TA, { referenceNumber: "BR-TWIN" }), 1);
  const b = await create(fields({ referenceNumber: "BR-TWIN", idempotencyKey: key("twin-2"), confirmPossibleDuplicate: "true" }));
  assert.deepEqual([a.status, b.status], [201, 201], a.text + b.text);
  assert.notEqual(a.id, b.id);
  assert.equal(await count(TA, { referenceNumber: "BR-TWIN" }), 2);
});

test("keys are per tenant: tenant B's same key is its own batch, and never returns tenant A's", { skip }, async () => {
  const k = key("tenant");
  const a = await create(fields({ referenceNumber: "BR-TEN-A", idempotencyKey: k }));
  const b = await create(fields({ referenceNumber: "BR-TEN-B", idempotencyKey: k }), { auth: CRM_B });
  assert.deepEqual([a.status, b.status, b.replayed], [201, 201, false], a.text + b.text);
  assert.notEqual(b.id, a.id);
  assert.equal(b.data.referenceNumber, "BR-TEN-B");
  assert.equal(await count(TB, { idempotencyKey: k }), 1);
  assert.equal(await count(TA, { idempotencyKey: k }), 1);
});

test("file import through the router: the retry neither creates a batch nor imports the file again", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-FILE", idempotencyKey: key("file") });
  const file = xlsxFile([[MEMBER, "Example", "Alex", "Alex Example", 15.15]]);
  const r1 = await create(f, { file });
  const r2 = await create(f, { file });
  assert.deepEqual([r1.status, r2.status, r2.replayed, r2.id], [201, 200, true, r1.id], r1.text + r2.text);
  const saved = await BatchDetail.find({ tenantId: TA, referenceNumber: "BR-FILE" }).lean();
  assert.equal(saved.length, 1);
  const rows = (saved[0].batchPayments || []).length + (saved[0].batchExceptions || []).length;
  assert.equal(rows, 1, JSON.stringify(saved[0]));
});

test("a deleted batch's key is not reused: 409, nothing created", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-DEL", idempotencyKey: key("deleted") });
  const r1 = await create(f);
  await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { isDeleted: true } });
  const r2 = await create(f);
  assert.deepEqual([r2.status, r2.code], [409, "IDEMPOTENCY_KEY_REUSED"], r2.text);
  assert.equal(await count(TA, { referenceNumber: "BR-DEL" }), 1);
});

test("service restart between attempts: the retry is still a replay", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-RESTART", idempotencyKey: key("restart") });
  const r1 = await create(f);
  await mongoose.disconnect();
  await connectDB(localDb, { autoIndex: false });
  const r2 = await create(f);
  assert.deepEqual([r1.status, r2.status, r2.replayed, r2.id], [201, 200, true, r1.id], r1.text + r2.text);
  assert.equal(await count(TA, { referenceNumber: "BR-RESTART" }), 1);
});

test("batches created before the fix (no key) are unaffected by the index", { skip }, async () => {
  for (let i = 0; i < 2; i += 1) {
    await seedBatchDetail(BatchDetail, { tenantId: TA, type: "deduction", batchDate: new Date("2026-01-01"), paymentDate: new Date("2026-01-01"), referenceNumber: "BR-LEGACY-ROW", createdBy: "staff-1" });
  }
  assert.equal(await count(TA, { referenceNumber: "BR-LEGACY-ROW" }), 2);
});

// ---- file import state (owner condition, 2026-12-28): a repeat reports success only for a batch
// whose file import completed; a failed or stopped import is run again (it replaces the batch's
// rows, never appends), a running one is 503 BATCH_IMPORT_IN_PROGRESS.
const oneRow = () => xlsxFile([[MEMBER, "Example", "Alex", "Alex Example", 15.15]]);
const rowsOf = async (ref) => {
  const b = await BatchDetail.findOne({ tenantId: TA, referenceNumber: ref }).lean();
  return { payments: (b.batchPayments || []).length, exceptions: (b.batchExceptions || []).length, status: b.fileImportStatus, b };
};

test("a failed import is never replayed as success: 502 while it still fails, then the retry completes it once", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-IMPFAIL", idempotencyKey: key("impfail") });
  profileDown = true;
  try {
    const r1 = await create(f, { file: oneRow() });
    assert.equal(r1.status, 201, r1.text);
    assert.match(r1.message, /File processing failed/);
    assert.equal((await rowsOf("BR-IMPFAIL")).status, "failed");
    const r2 = await create(f, { file: oneRow() });
    assert.deepEqual([r2.status, r2.code], [502, "BATCH_IMPORT_FAILED"], r2.text);
    assert.equal((await rowsOf("BR-IMPFAIL")).status, "failed");
  } finally {
    profileDown = false;
  }
  const r3 = await create(f, { file: oneRow() });
  assert.deepEqual([r3.status, r3.replayed, r3.resumed], [200, true, true], r3.text);
  const r4 = await create(f, { file: oneRow() });
  assert.deepEqual([r4.status, r4.replayed, r4.resumed], [200, true, false], r4.text);
  const after = await rowsOf("BR-IMPFAIL");
  assert.deepEqual([after.status, after.payments + after.exceptions], ["completed", 1]);
  assert.equal(await count(TA, { referenceNumber: "BR-IMPFAIL" }), 1);
});

test("an import still running: 503 BATCH_IMPORT_IN_PROGRESS, nothing new created or imported", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-RUNNING", idempotencyKey: key("running") });
  const r1 = await create(f, { file: oneRow() });
  assert.equal(r1.status, 201, r1.text);
  await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { fileImportStatus: "importing", fileImportStartedAt: new Date(), batchPayments: [], batchExceptions: [] } });
  const r2 = await create(f, { file: oneRow() });
  assert.deepEqual([r2.status, r2.code], [503, "BATCH_IMPORT_IN_PROGRESS"], r2.text);
  const st = await rowsOf("BR-RUNNING");
  assert.deepEqual([st.payments + st.exceptions, await count(TA, { referenceNumber: "BR-RUNNING" })], [0, 1]);
});

test("an import stopped by a restart (stale 'importing'): the retry completes it once", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-STOPPED", idempotencyKey: key("stopped") });
  const r1 = await create(f, { file: oneRow() });
  await BatchDetail.updateOne(
    { _id: r1.id, tenantId: TA },
    { $set: { fileImportStatus: "importing", fileImportStartedAt: new Date(Date.now() - BATCH_IMPORT_STALE_MS - 1000), batchPayments: [], batchExceptions: [] } },
  );
  await mongoose.disconnect();
  await connectDB(localDb, { autoIndex: false });
  const r2 = await create(f, { file: oneRow() });
  assert.deepEqual([r2.status, r2.replayed, r2.resumed, r2.id], [200, true, true, r1.id], r2.text);
  const st = await rowsOf("BR-STOPPED");
  assert.deepEqual([st.status, st.payments + st.exceptions], ["completed", 1]);
});

test("concurrent retries of a failed import: one re-run, the rest wait; one batch, rows imported once", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-IMPCONC", idempotencyKey: key("impconc") });
  const r1 = await create(f, { file: oneRow() });
  await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { fileImportStatus: "failed", batchPayments: [], batchExceptions: [] } });
  const rs = await Promise.all(Array.from({ length: 6 }, () => create(f, { file: oneRow() })));
  assert.ok(rs.every((r) => r.status === 200 || (r.status === 503 && r.code === "BATCH_IMPORT_IN_PROGRESS")), rs.map((r) => r.text).join("\n"));
  assert.equal(rs.filter((r) => r.resumed).length, 1);
  const st = await rowsOf("BR-IMPCONC");
  assert.deepEqual([st.status, st.payments + st.exceptions, await count(TA, { referenceNumber: "BR-IMPCONC" })], ["completed", 1, 1]);
});

test("a failed import on a batch that is no longer pending: 409 BATCH_IMPORT_INCOMPLETE, nothing imported", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-NOTPEND", idempotencyKey: key("notpend") });
  const r1 = await create(f, { file: oneRow() });
  await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { fileImportStatus: "failed", batchStatus: "processed", batchPayments: [], batchExceptions: [] } });
  const r2 = await create(f, { file: oneRow() });
  assert.deepEqual([r2.status, r2.code], [409, "BATCH_IMPORT_INCOMPLETE"], r2.text);
  const st = await rowsOf("BR-NOTPEND");
  assert.equal(st.payments + st.exceptions, 0);
});

test("retries and a resumed import, then batch processing: ledger and member balance posted once", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-LEDGER", idempotencyKey: key("ledger") });
  profileDown = true;
  try {
    await create(f, { file: oneRow() });
  } finally {
    profileDown = false;
  }
  await Promise.all([create(f, { file: oneRow() }), create(f, { file: oneRow() })]);
  await create(f, { file: oneRow() });
  const { b, payments } = await rowsOf("BR-LEDGER");
  assert.equal(payments, 1, JSON.stringify(b));
  const credit = async () => (await MaterializedBalance.find({ tenantId: TA, memberId: MEMBER, accountCode: "2020" }).lean()).reduce((sum, x) => sum + x.amount, 0);
  const before = await credit();
  const out = await processBatchViaJob(BatchDetail, b._id, TA);
  assert.equal(out.success, true, JSON.stringify(out));
  assert.equal(out.failed, 0, JSON.stringify(out.errors));
  const txns = await GL.find({ tenantId: TA, docNo: { $in: out.results.map((x) => x.docNo) } }).lean();
  const lines = txns.flatMap((t) => t.entries);
  const sum = (dc) => lines.filter((l) => l.dc === dc).reduce((acc, l) => acc + l.amount, 0);
  assert.deepEqual([txns.length, sum("D"), sum("C"), (await credit()) - before], [1, 1515, 1515, -1515]);
  assert.equal(await count(TA, { referenceNumber: "BR-LEDGER" }), 1);
});

// ---- Manual Payment Entry on a batch whose import is incomplete (review finding, 2026-12-28)
// separate, deliberately identical payments: confirmed (Option C) so the warning does not apply
const addManual = (batchId, ref, k) => fetch(`http://127.0.0.1:${port()}/api/batch-details/add-profile/${batchId}`, {
  method: "POST",
  headers: { authorization: CRM_A, "content-type": "application/json" },
  body: JSON.stringify({ membershipNumber: MEMBER, memberName: "Alex Example", badgeReferenceNumber: ref, amountCents: 2020, idempotencyKey: k, confirmPossibleDuplicate: true }),
}).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

test("a manual payment added after a failed import is kept when the retry re-runs the import", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-MANUAL", idempotencyKey: key("manual") });
  profileDown = true;
  try { await create(f, { file: oneRow() }); } finally { profileDown = false; }
  const b = await BatchDetail.findOne({ tenantId: TA, referenceNumber: "BR-MANUAL" }).lean();
  const m = await addManual(b._id, "BR-MANUAL", key("manual-entry"));
  assert.equal(m.status, 200, JSON.stringify(m.json));
  const r = await create(f, { file: oneRow() });
  assert.deepEqual([r.status, r.replayed, r.resumed], [200, true, true], r.text);
  const after = await BatchDetail.findOne({ _id: b._id, tenantId: TA }).lean();
  const manual = after.batchPayments.filter((p) => p.idempotencyKey);
  assert.deepEqual([after.fileImportStatus, after.batchPayments.length + after.batchExceptions.length, manual.length, manual[0].idempotencyKey], ["completed", 2, 1, key("manual-entry")]);
  // a second retry replays: nothing imported or added again
  const r2 = await create(f, { file: oneRow() });
  assert.deepEqual([r2.status, r2.resumed], [200, false], r2.text);
  const again = await BatchDetail.findOne({ _id: b._id, tenantId: TA }).lean();
  assert.equal(again.batchPayments.length + again.batchExceptions.length, 2);
});

test("a manual payment while the import is running: 503 BATCH_IMPORT_IN_PROGRESS, not added; added once the import stopped, and kept by the re-run", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-MANRUN", idempotencyKey: key("manrun") });
  const r1 = await create(f, { file: oneRow() });
  await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { fileImportStatus: "importing", fileImportStartedAt: new Date(), batchPayments: [], batchExceptions: [] } });
  const m1 = await addManual(r1.id, "BR-MANRUN", key("manrun-entry"));
  assert.deepEqual([m1.status, m1.json?.code], [503, "BATCH_IMPORT_IN_PROGRESS"]);
  assert.equal((await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean()).batchPayments.length, 0);
  await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { fileImportStartedAt: new Date(Date.now() - BATCH_IMPORT_STALE_MS - 1000) } });
  const m2 = await addManual(r1.id, "BR-MANRUN", key("manrun-entry"));
  assert.equal(m2.status, 200, JSON.stringify(m2.json));
  const r2 = await create(f, { file: oneRow() });
  assert.deepEqual([r2.status, r2.resumed], [200, true], r2.text);
  const after = await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean();
  assert.deepEqual([after.fileImportStatus, after.batchPayments.filter((p) => p.idempotencyKey).length], ["completed", 1]);
});

// ---- an incomplete import is never processed or reported as imported (P0, owner 2026-12-28)
const processBatch = (batchId) => fetch(`http://127.0.0.1:${port()}/api/batch-details/process/${batchId}`, {
  method: "POST",
  headers: { authorization: CRM_A, "content-type": "application/json" },
  body: "{}",
}).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

test("the first request of a failed import answers 201 with code BATCH_IMPORT_FAILED and fileImportStatus failed", { skip }, async () => {
  profileDown = true;
  let r;
  try { r = await create(fields({ referenceNumber: "BR-FIRSTFAIL", idempotencyKey: key("firstfail") }), { file: oneRow() }); } finally { profileDown = false; }
  assert.deepEqual([r.status, r.code, r.data?.fileImportStatus], [201, "BATCH_IMPORT_FAILED", "failed"], r.text);
});

for (const [label, state] of [["failed", "failed"], ["still importing", "importing"]]) {
  test(`a batch whose import is ${label} cannot be processed, even with a manual payment in it: 409, still pending`, { skip }, async () => {
    const ref = `BR-NOPROC-${state}`;
    const r1 = await create(fields({ referenceNumber: ref, idempotencyKey: key(`noproc-${state}`) }), { file: oneRow() });
    await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { fileImportStatus: state, fileImportStartedAt: new Date(Date.now() - BATCH_IMPORT_STALE_MS - 1000), batchPayments: [], batchExceptions: [] } });
    assert.equal((await addManual(r1.id, ref, key(`noproc-entry-${state}`))).status, 200);
    const p = await processBatch(r1.id);
    assert.deepEqual([p.status, p.json?.code], [409, "BATCH_IMPORT_INCOMPLETE"], JSON.stringify(p.json));
    assert.equal((await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean()).batchStatus, "pending");
  });
}

test("a completed import, and a batch created before the fix (no import status), can still be queued for processing", { skip }, async () => {
  const r1 = await create(fields({ referenceNumber: "BR-PROCOK", idempotencyKey: key("procok") }), { file: oneRow() });
  assert.equal((await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean()).batchPayments.length, 1);
  const p1 = await processBatch(r1.id);
  assert.equal(p1.status, 202, JSON.stringify(p1.json));
  // a batch as created before the fix: the same imported row, no key and no import status
  const imported = (await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean()).batchPayments[0];
  const legacy = await seedBatchDetail(BatchDetail, {
    tenantId: TA, type: "deduction", batchDate: new Date("2026-03-01"), paymentDate: new Date("2026-03-01"),
    referenceNumber: "BR-LEGACY-PROC", createdBy: "staff-1", batchPayments: [imported],
  });
  const p2 = await processBatch(legacy._id);
  assert.equal(p2.status, 202, JSON.stringify(p2.json));
  assert.deepEqual(
    (await BatchDetail.find({ _id: { $in: [r1.id, legacy._id] }, tenantId: TA }).lean()).map((b) => b.batchStatus).sort(),
    ["queued", "queued"],
  );
});

test("409 for a reused batch key says which batch it created (P0 key retention)", { skip }, async () => {
  const f = fields({ referenceNumber: "BR-OUTCOME", idempotencyKey: key("outcome") });
  const r1 = await create(f);
  assert.equal(r1.status, 201, r1.text);
  const r2 = await create({ ...f, referenceNumber: "BR-OUTCOME-2" });
  assert.deepEqual([r2.status, r2.code], [409, "IDEMPOTENCY_KEY_REUSED"], r2.text);
  assert.deepEqual(r2.keyOutcome, { applied: true, batchId: r1.id, referenceNumber: "BR-OUTCOME", type: "deduction", isDeleted: false, fileImportStatus: null });
});

test("concurrent creation retries, Manual Payment entries and processing requests on a failed import: no payment lost, rows once, processing only after completion, ledger once", { skip }, async () => {
  const ref = "BR-MIXED";
  const f = fields({ referenceNumber: ref, idempotencyKey: key("mixed") });
  profileDown = true;
  try { await create(f, { file: oneRow() }); } finally { profileDown = false; }
  const b = await BatchDetail.findOne({ tenantId: TA, referenceNumber: ref }).lean();
  assert.equal(b.fileImportStatus, "failed");
  assert.equal((await addManual(b._id, ref, key("mixed-m0"))).status, 200);
  const ops = [
    ...[1, 2, 3].map(() => create(f, { file: oneRow() }).then((r) => ({ kind: "retry", status: r.status, resumed: r.resumed, text: r.text }))),
    ...[1, 2, 3].map((n) => addManual(b._id, ref, key(`mixed-m${n}`)).then((r) => ({ kind: "manual", n, status: r.status, code: r.json?.code }))),
    ...[1, 2].map(() => processBatch(b._id).then((r) => ({ kind: "process", status: r.status, code: r.json?.code }))),
  ];
  const rs = await Promise.all(ops);
  const after = await BatchDetail.findOne({ _id: b._id, tenantId: TA }).lean();
  // every manual entry that was accepted is in the batch; refused ones were refused as "import in progress"
  const accepted = rs.filter((r) => r.kind === "manual" && r.status === 200).map((r) => key(`mixed-m${r.n}`));
  assert.ok(rs.filter((r) => r.kind === "manual").every((r) => r.status === 200 || (r.status === 503 && r.code === "BATCH_IMPORT_IN_PROGRESS")), JSON.stringify(rs));
  const manualKeys = after.batchPayments.filter((p) => p.idempotencyKey).map((p) => p.idempotencyKey).sort();
  assert.deepEqual(manualKeys, [key("mixed-m0"), ...accepted].sort());
  // the file row is imported exactly once, and only one retry re-ran the import
  assert.equal(after.batchPayments.filter((p) => !p.idempotencyKey).length + after.batchExceptions.length, 1);
  assert.equal(rs.filter((r) => r.kind === "retry" && r.resumed).length, 1, JSON.stringify(rs));
  // processing: refused while incomplete; a queue that succeeded did so only on a completed import
  assert.ok(rs.filter((r) => r.kind === "process").every((r) => r.status === 202 || r.status === 409 || r.status === 400), JSON.stringify(rs));
  assert.equal(after.fileImportStatus, "completed");
  // ledger: posting the batch's payments once gives one transaction per payment
  // a process request may already have queued it (202); otherwise the helper queues it
  const out = await processBatchViaJob(BatchDetail, b._id, TA);
  assert.equal(out.success, true, JSON.stringify(out));
  assert.equal(out.failed, 0, JSON.stringify(out.errors));
  assert.equal(out.results.length, after.batchPayments.length);
});

// ---- Option C (owner, 2026-12-29): a possible duplicate batch is warned about, never refused
test("possible duplicate batch: same type, reference (any case, spaces), batch and payment date: 409 with the existing batch; nothing created", { skip }, async () => {
  const first = await create(fields({ referenceNumber: "BR-PD-1", idempotencyKey: key("pdb-1") }));
  assert.equal(first.status, 201, first.text);
  const r = await create(fields({ referenceNumber: "  br-pd-1 ", idempotencyKey: key("pdb-2") }), { file: oneRow() });
  assert.deepEqual([r.status, r.code], [409, "POSSIBLE_DUPLICATE"], r.text);
  const d = JSON.parse(r.text).possibleDuplicate;
  assert.deepEqual([d.kind, d.batchId, d.referenceNumber, d.type, d.createdByMe], ["batch", first.id, "BR-PD-1", "deduction", true]);
  assert.ok(d.createdAt);
  assert.equal(await count(TA, { referenceNumber: { $regex: /^\s*br-pd-1\s*$/i } }), 1);
  // the key was not used: confirming with the same key creates (and imports) once; a retry replays
  const ok = await create(fields({ referenceNumber: "  br-pd-1 ", idempotencyKey: key("pdb-2"), confirmPossibleDuplicate: "true" }), { file: oneRow() });
  assert.equal(ok.status, 201, ok.text);
  const again = await create(fields({ referenceNumber: "  br-pd-1 ", idempotencyKey: key("pdb-2"), confirmPossibleDuplicate: "true" }), { file: oneRow() });
  assert.deepEqual([again.status, again.replayed], [200, true], again.text);
  assert.equal(await count(TA, { referenceNumber: { $regex: /^\s*br-pd-1\s*$/i } }), 2);
});

test("no batch warning for another payment date, another type, a deleted batch, another tenant, or a repeat of the same key", { skip }, async () => {
  const base = await create(fields({ referenceNumber: "BR-PDN", idempotencyKey: key("pdbn-1") }));
  assert.equal(base.status, 201, base.text);
  const repeat = await create(fields({ referenceNumber: "BR-PDN", idempotencyKey: key("pdbn-1") }));
  assert.deepEqual([repeat.status, repeat.replayed], [200, true], repeat.text);
  assert.equal((await create(fields({ referenceNumber: "BR-PDN", paymentDate: "2026-03-06", idempotencyKey: key("pdbn-2") }))).status, 201);
  assert.equal((await create(fields({ referenceNumber: "BR-PDN", type: "cheque", bank: "Example Bank", idempotencyKey: key("pdbn-3") }))).status, 201);
  assert.equal((await create(fields({ referenceNumber: "BR-PDN", idempotencyKey: key("pdbn-4") }), { auth: CRM_B })).status, 201);
  const gone = await create(fields({ referenceNumber: "BR-PDN-DEL", idempotencyKey: key("pdbn-5") }));
  await BatchDetail.updateOne({ _id: gone.id, tenantId: TA }, { $set: { isDeleted: true } });
  assert.equal((await create(fields({ referenceNumber: "BR-PDN-DEL", idempotencyKey: key("pdbn-6") }))).status, 201);
});

// ---- a batch is queued for processing at most once (P0, 2026-12-29): posting has no per-payment
// duplicate guard, so a second job would post every payment again
test("concurrent process requests: exactly one queues (202), the others 400 BATCH_ALREADY_QUEUED", { skip }, async () => {
  const r1 = await create(fields({ referenceNumber: "BR-QONCE", idempotencyKey: key("qonce") }), { file: oneRow() });
  const rs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => processBatch(r1.id)));
  assert.equal(rs.filter((r) => r.status === 202).length, 1, JSON.stringify(rs));
  assert.ok(rs.filter((r) => r.status !== 202).every((r) => r.status === 400), JSON.stringify(rs));
  assert.equal((await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean()).batchStatus, "queued");
});

test("a process request overtaken by the job (the batch was claimed after it was read) does not queue it again", { skip }, async () => {
  const r1 = await create(fields({ referenceNumber: "BR-QOVERTAKEN", idempotencyKey: key("qovertaken") }), { file: oneRow() });
  const original = BatchDetail.updateOne;
  BatchDetail.updateOne = async function (filter, update, ...rest) {
    if (update?.$set?.batchStatus === "queued") {
      // the job claims the batch between this request's read and its queue update
      await BatchDetail.collection.updateOne({ _id: new mongoose.Types.ObjectId(r1.id) }, { $set: { batchStatus: "processing_in_progress", processedTransactions: 1 } });
    }
    return original.call(this, filter, update, ...rest);
  };
  let p;
  try { p = await processBatch(r1.id); } finally { BatchDetail.updateOne = original; }
  assert.deepEqual([p.status, p.json?.code, p.json?.batchStatus], [400, "BATCH_ALREADY_QUEUED", "processing_in_progress"], JSON.stringify(p.json));
  const after = await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean();
  assert.deepEqual([after.batchStatus, after.processedTransactions], ["processing_in_progress", 1]);
});

// Changed deliberately by the P0 containment (owner, 2026-12-29): this test used to expect one re-queue
// of a failed batch; a failed batch is now never queued again.
test("a batch whose processing failed (stored before the marker existed) is never queued again: 409 BATCH_PROCESSING_FAILED, also concurrently", { skip }, async () => {
  const r1 = await create(fields({ referenceNumber: "BR-QFAILED", idempotencyKey: key("qfailed") }), { file: oneRow() });
  for (const status of ["failed", "Failed", " FAILED "]) {
    await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { batchStatus: status } });
    const rs = await Promise.all([1, 2, 3].map(() => processBatch(r1.id)));
    assert.deepEqual(rs.map((r) => [r.status, r.json?.code]), [1, 2, 3].map(() => [409, "BATCH_PROCESSING_FAILED"]), status);
    assert.equal((await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean()).batchStatus.trim(), status.trim(), "status untouched (the schema trims)");
  }
});

// Duplicate delivery (owner condition on #55, 2026-12-29): the job is started by the cron and by the
// batch.process.requested consumer; a duplicated or redelivered request must not post twice. The job
// claims the batch with one conditional update (queued -> processing_in_progress), so of concurrent
// runs exactly one posts, and a run after completion posts nothing.
const { runBatchProcessing } = await import("../services/batch.process.job.service.js");
const batchGl = (ref) => GL.countDocuments({ tenantId: TA, memo: { $regex: `Ref: ${ref}( |$)` } });

test("duplicate delivery: concurrent and repeated runs of one queued batch post its payments once", { skip }, async () => {
  const r1 = await create(fields({ referenceNumber: "BR-DUPRUN", idempotencyKey: key("duprun") }), { file: oneRow() });
  assert.equal((await processBatch(r1.id)).status, 202);
  const runs = await Promise.all([1, 2, 3, 4].map(() => runBatchProcessing(r1.id, TA, {})));
  assert.equal(runs.filter((r) => r.success && r.processed > 0).length, 1, JSON.stringify(runs));
  const after = await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean();
  assert.equal(after.batchStatus, "processed");
  assert.equal(await batchGl("BR-DUPRUN"), after.batchPayments.length);
  // redelivered after completion: nothing posted
  const again = await runBatchProcessing(r1.id, TA, {});
  assert.deepEqual([again.success, again.processed], [true, 0]);
  assert.equal(await batchGl("BR-DUPRUN"), after.batchPayments.length);
  // and it cannot be queued again
  assert.equal((await processBatch(r1.id)).status, 400);
});

test("a queued request survives a restart: it is state in the database, claimed by the next run", { skip }, async () => {
  const r1 = await create(fields({ referenceNumber: "BR-RESTART-Q", idempotencyKey: key("restart-queued") }), { file: oneRow() });
  assert.ok(r1.id, r1.text);
  assert.equal((await processBatch(r1.id)).status, 202);
  // nothing in memory: a fresh read of the batch is all the next run (cron or consumer) needs
  assert.equal((await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean()).batchStatus, "queued");
  const run = await runBatchProcessing(r1.id, TA, {});
  assert.equal(run.success, true, JSON.stringify(run));
  assert.equal(await batchGl("BR-RESTART-Q"), 1);
});

// Pending-batch check at the database update (owner condition on #54, 2026-12-29): Manual Payment
// entries racing a processing request either land before the batch is queued (and are processed with
// it) or are refused; none is lost or added to a queued batch afterwards.
test("concurrent Manual Payment entries and a processing request: every accepted entry is in the batch the job posts; the rest are refused BATCH_NOT_PENDING", { skip }, async () => {
  const ref = "BR-RACE-MP";
  const r1 = await create(fields({ referenceNumber: ref, idempotencyKey: key("race-mp") }), { file: oneRow() });
  const ops = [
    ...[1, 2, 3, 4, 5].map((n) => addManual(r1.id, ref, key(`race-mp-${n}`)).then((r) => ({ kind: "manual", n, status: r.status, code: r.json?.code }))),
    processBatch(r1.id).then((r) => ({ kind: "process", status: r.status })),
  ];
  const rs = await Promise.all(ops);
  assert.equal(rs.find((r) => r.kind === "process").status, 202, JSON.stringify(rs));
  const manual = rs.filter((r) => r.kind === "manual");
  assert.ok(manual.every((r) => r.status === 200 || (r.status === 409 && r.code === "BATCH_NOT_PENDING")), JSON.stringify(rs));
  const accepted = manual.filter((r) => r.status === 200).map((r) => key(`race-mp-${r.n}`)).sort();
  const queued = await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean();
  assert.equal(queued.batchStatus, "queued");
  assert.deepEqual(queued.batchPayments.filter((p) => p.idempotencyKey).map((p) => p.idempotencyKey).sort(), accepted);
  // the job posts exactly the batch's payments, accepted entries included
  const run = await runBatchProcessing(r1.id, TA, {});
  assert.equal(run.success, true, JSON.stringify(run));
  assert.equal(await batchGl(ref), queued.batchPayments.length);
  // after queueing, every new entry is refused at the update
  const late = await addManual(r1.id, ref, key("race-mp-late"));
  assert.deepEqual([late.status, late.json?.code], [409, "BATCH_NOT_PENDING"]);
});

// Owner condition on Option C (2026-12-29): a confirmed batch creation is still bound to its key.
test("confirmation does not bypass batch idempotency: confirmed repeats create one batch; the key with other fields is still 409", { skip }, async () => {
  assert.equal((await create(fields({ referenceNumber: "BR-CB", idempotencyKey: key("cb-1") }))).status, 201);
  const confirmed = (k, extra = {}) => fields({ referenceNumber: "BR-CB", idempotencyKey: k, confirmPossibleDuplicate: "true", ...extra });
  const rs = await Promise.all([1, 2, 3].map(() => create(confirmed(key("cb-2")))));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 200, 201], rs.map((r) => r.text).join("\n"));
  assert.equal(await count(TA, { referenceNumber: "BR-CB" }), 2);
  const reused = await create(confirmed(key("cb-2"), { description: "Other details" }));
  assert.deepEqual([reused.status, reused.code], [409, "IDEMPOTENCY_KEY_REUSED"], reused.text);
  assert.equal(await count(TA, { referenceNumber: "BR-CB" }), 2);
});

// ---- P0 containment (owner, 2026-12-29): a batch whose processing failed part-way is never processed
// again. Fictional data, throwaway mongod. The failure is a database error on the progress update after
// the first chunk was posted (PROCESS_BATCH_CHUNK_SIZE is read at import, so the test makes chunk 1 the
// whole batch and fails the first progress write instead: the payments are posted, the job fails).
async function failPartWay(batchId) {
  const real = BatchDetail.updateOne.bind(BatchDetail);
  let thrown = false;
  BatchDetail.updateOne = function (filter, update, ...rest) {
    const set = update?.$set || {};
    // protocol 2: every payment is posted (each with its posting state), then the completion write fails
    if (!thrown && set.batchStatus === "processed") {
      thrown = true;
      throw new Error("simulated database failure after posting began");
    }
    return real(filter, update, ...rest);
  };
  try {
    return await runBatchProcessing(batchId, TA, {});
  } finally {
    BatchDetail.updateOne = real;
  }
}

test("a failure after posting (the completion write fails): guarded retries complete it without posting again; a failure that persists is frozen after 3 attempts and never processed again", { skip }, async () => {
  // batches other tests left in progress would hold the cron's queue
  await BatchDetail.updateMany({ tenantId: { $in: [TA, TB] }, batchStatus: { $in: ["queued", "processing", "processing_in_progress"] } }, { $set: { batchStatus: "processed" } });
  const ref = "BR-PARTFAIL";
  const r1 = await create(fields({ referenceNumber: ref, idempotencyKey: key("partfail") }), { file: oneRow() });
  assert.equal((await addManual(r1.id, ref, key("partfail-m1"))).status, 200);
  assert.equal((await processBatch(r1.id)).status, 202);
  const run = await failPartWay(r1.id);
  assert.equal(run.success, false, JSON.stringify(run));
  assert.equal(run.recoveryScheduled, true);
  await assertWaitingForRetry(r1.id, 1);
  const posted = await batchGl(ref);
  assert.equal(posted, 2, "both payments were posted before the failure");
  const glBefore = await GL.countDocuments({ tenantId: TA });

  // repeated and concurrent re-processing requests and duplicate deliveries: refused, nothing posted
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => processBatch(r1.id)));
  assert.ok(rs.every((r) => r.status === 400), JSON.stringify(rs.map((r) => r.status)));
  const again = await Promise.all([1, 2].map(() => runBatchProcessing(r1.id, TA, {})));
  assert.ok(again.every((r) => !r.success && !r.processed), JSON.stringify(again));
  assert.equal(await GL.countDocuments({ tenantId: TA }), glBefore);

  // the failure persists: each due retry replays the 2 posted payments (no new entry) and fails again
  const real = BatchDetail.updateOne.bind(BatchDetail);
  BatchDetail.updateOne = function (filter, update, ...rest) {
    if (update?.$set?.batchStatus === "processed") throw new Error("simulated persistent database failure");
    return real(filter, update, ...rest);
  };
  try {
    for (const attempt of [2, 3]) {
      await makeRetryDue(r1.id);
      await cronTick();
      await assertWaitingForRetry(r1.id, attempt);
    }
    await makeRetryDue(r1.id);
    await cronTick();
  } finally {
    BatchDetail.updateOne = real;
  }
  const frozen = await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean();
  assert.equal(frozen.batchStatus, "failed");
  assert.ok(frozen.processingFailedAt instanceof Date);
  assert.equal(frozen.requiresReconciliation, true);
  assert.equal(frozen.recoveryAttempts, 3, "never more than 3 automatic attempts");
  assert.match(frozen.processingFailureReason, /^BATCH_RECOVERY_EXHAUSTED: interrupted again after 3 automatic recovery attempt/);
  assert.equal(frozen.recoveryState, null);
  assert.equal(await batchGl(ref), posted, "retries never posted a payment twice");
  assert.equal(await GL.countDocuments({ tenantId: TA }), glBefore);
  await assertLedgerMatchesBalances();

  // frozen for good: refused by hand, never claimed by the cron
  const rs2 = await Promise.all([1, 2, 3].map(() => processBatch(r1.id)));
  assert.deepEqual(rs2.map((r) => [r.status, r.json?.code]), [1, 2, 3].map(() => [409, "BATCH_PROCESSING_FAILED"]));
  assert.match(rs2[0].json.message, /may already be posted/);
  await makeRetryDue(r1.id);
  await cronTick();
  assert.equal(await batchGl(ref), posted);
  const after = await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean();
  assert.equal(after.batchStatus, "failed");
  assert.equal(String(after.processingFailedAt), String(frozen.processingFailedAt));
});

test("the marker holds even if the status is changed back: re-queue refused, and the job will not claim a queued batch that carries it", { skip }, async () => {
  const ref = "BR-MARKED";
  const r1 = await create(fields({ referenceNumber: ref, idempotencyKey: key("marked") }), { file: oneRow() });
  await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { batchStatus: "pending", processingFailedAt: new Date("2026-03-01") } });
  const r = await processBatch(r1.id);
  assert.deepEqual([r.status, r.json?.code], [409, "BATCH_PROCESSING_FAILED"]);
  await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { batchStatus: "queued" } });
  const run = await runBatchProcessing(r1.id, TA, {});
  assert.equal(run.success, false, JSON.stringify(run));
  assert.equal(await batchGl(ref), 0);
  assert.equal((await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean()).batchStatus, "queued");
});

test("a batch that fails while it is being read for queueing is not queued: the queue update itself excludes the marker", { skip }, async () => {
  const ref = "BR-FAILRACE";
  const r1 = await create(fields({ referenceNumber: ref, idempotencyKey: key("failrace") }), { file: oneRow() });
  const real = BatchDetail.updateOne.bind(BatchDetail);
  BatchDetail.updateOne = async function (filter, update, ...rest) {
    if (update?.$set?.batchStatus === "queued") {
      // the marker lands between the request's read and its queue update (status unchanged)
      await real({ _id: r1.id, tenantId: TA }, { $set: { processingFailedAt: new Date() } });
    }
    return real(filter, update, ...rest);
  };
  let r;
  try {
    r = await processBatch(r1.id);
  } finally {
    BatchDetail.updateOne = real;
  }
  assert.deepEqual([r.status, r.json?.code], [409, "BATCH_PROCESSING_FAILED"]);
  assert.notEqual((await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean()).batchStatus, "queued");
});

test("a batch that never failed is unaffected: pending batches queue and post as before", { skip }, async () => {
  const ref = "BR-NOTFAILED";
  const r1 = await create(fields({ referenceNumber: ref, idempotencyKey: key("notfailed") }), { file: oneRow() });
  assert.equal((await processBatch(r1.id)).status, 202);
  assert.equal((await runBatchProcessing(r1.id, TA, {})).success, true);
  assert.equal(await batchGl(ref), 1);
  const b = await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean();
  assert.deepEqual([b.batchStatus, b.processingFailedAt ?? null], ["processed", null]);
});

// The live path is the cron (the batch.process.requested consumer has no publisher today): it claims
// queued -> processing_in_progress itself and then runs the job with alreadyClaimed. Both steps exclude
// the marker. Other batches of this file are settled first so the cron's oldest-first pick and its
// "one batch in progress" wait cannot make the check vacuous.
const { tick: cronTick } = await import("../services/batch.processing.cron.service.js");
test("the cron path: a marked queued batch is never claimed or posted; an unmarked one still is", { skip }, async () => {
  await BatchDetail.updateMany(
    { tenantId: TA, batchStatus: { $in: ["queued", "processing", "processing_in_progress"] } },
    { $set: { batchStatus: "processed" } }
  );
  const marked = await create(fields({ referenceNumber: "BR-CRON-MARKED", idempotencyKey: key("cron-marked") }), { file: oneRow() });
  await BatchDetail.updateOne({ _id: marked.id, tenantId: TA }, { $set: { batchStatus: "queued", processingFailedAt: new Date("2026-03-01") } });
  await cronTick();
  await cronTick();
  assert.equal((await BatchDetail.findOne({ _id: marked.id, tenantId: TA }).lean()).batchStatus, "queued");
  assert.equal(await batchGl("BR-CRON-MARKED"), 0);
  // already claimed (e.g. the claim happened before the marker was read): the load refuses it too
  await BatchDetail.updateOne({ _id: marked.id, tenantId: TA }, { $set: { batchStatus: "processing_in_progress" } });
  const run = await runBatchProcessing(marked.id, TA, { alreadyClaimed: true });
  assert.equal(run.success, false, JSON.stringify(run));
  assert.equal(await batchGl("BR-CRON-MARKED"), 0);
  await BatchDetail.updateOne({ _id: marked.id, tenantId: TA }, { $set: { batchStatus: "failed" } });
  // control: an unmarked queued batch is claimed and posted by the cron
  const plain = await create(fields({ referenceNumber: "BR-CRON-PLAIN", idempotencyKey: key("cron-plain") }), { file: oneRow() });
  assert.equal((await processBatch(plain.id)).status, 202);
  await cronTick();
  assert.equal((await BatchDetail.findOne({ _id: plain.id, tenantId: TA }).lean()).batchStatus, "processed");
  assert.equal(await batchGl("BR-CRON-PLAIN"), 1);
});

const deleteBatch = (batchId) => fetch(`http://127.0.0.1:${port()}/api/batch-details/${batchId}`, {
  method: "DELETE",
  headers: { authorization: CRM_A },
}).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

test("a batch whose processing failed cannot be deleted (409 BATCH_PROCESSING_FAILED), marker or status; a pending batch still can", { skip }, async () => {
  for (const [ref, set] of [
    ["BR-DEL-FAILED", { batchStatus: "failed" }],
    ["BR-DEL-MARKED", { batchStatus: "pending", processingFailedAt: new Date("2026-03-01") }],
  ]) {
    const r1 = await create(fields({ referenceNumber: ref, idempotencyKey: key(ref.toLowerCase()) }), { file: oneRow() });
    await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: set });
    const rs = await Promise.all([1, 2].map(() => deleteBatch(r1.id)));
    assert.deepEqual(rs.map((r) => [r.status, r.json?.code]), [[409, "BATCH_PROCESSING_FAILED"], [409, "BATCH_PROCESSING_FAILED"]], ref);
    assert.equal(await count(TA, { _id: r1.id }), 1, `${ref} kept`);
  }
  const plain = await create(fields({ referenceNumber: "BR-DEL-PENDING", idempotencyKey: key("del-pending") }));
  assert.equal((await deleteBatch(plain.id)).status, 200);
  assert.equal(await count(TA, { _id: plain.id }), 0);
});

// ---- Interrupted processing (P0 containment, owner 2026-12-29). The real scheduler and worker path: a
// child process runs the cron tick and is SIGKILLed (a restart: no catch, no finally) before posting,
// during posting, and after posting but before completion is written. This process then plays the
// restarted service: its cron tick classifies the batch (no progress for longer than the lease) as
// failed + requiring reconciliation, never resumes it, and processes the next independent batch.
const { spawn: spawnChild } = await import("node:child_process");
const { recoverInterruptedBatches, BATCH_INTERRUPTED_ALERT } = await import("../services/batch.recovery.service.js");
const childScript = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "batchWorkerKilled.child.mjs");
const settleOtherBatches = () =>
  BatchDetail.updateMany(
    { tenantId: { $in: [TA, TB] }, batchStatus: { $in: ["queued", "processing", "processing_in_progress"] } },
    { $set: { batchStatus: "processed" } }
  );
async function batchOf(ref, keyName, manualCount) {
  const r1 = await create(fields({ referenceNumber: ref, idempotencyKey: key(keyName) }), { file: oneRow() });
  assert.ok(r1.id, r1.text);
  for (let n = 1; n <= manualCount; n += 1) {
    const m = await addManual(r1.id, ref, key(`${keyName}-m${n}`));
    assert.equal(m.status, 200, m.text);
  }
  return r1.id;
}
// Every ledger entry of the batch has exactly its posting state (deterministic docNo, same payment) and
// every posting state its ledger entry: nothing posted without a durable record, nothing recorded unposted.
async function assertPostingStateMatchesLedger(batchId, ref, expected) {
  const batch = await BatchDetail.findOne({ _id: batchId, tenantId: TA }).lean();
  const postings = await BatchPaymentPosting.find({ tenantId: TA, batchDetailId: String(batchId) }).lean();
  const entries = await GL.find({ tenantId: TA, memo: { $regex: `Ref: ${ref}( |$)` } }).select("docNo").lean();
  assert.equal(postings.filter((p) => p.state === "posted").length, expected, JSON.stringify(postings));
  assert.equal(entries.length, expected);
  const payIds = new Set(batch.batchPayments.map((p) => String(p._id)));
  for (const p of postings) {
    assert.equal(p.state, "posted");
    assert.ok(payIds.has(p.paymentId), "a posting for a payment of this batch");
    assert.equal(p.docNo, `batch-v2-${batchId}-${p.paymentId}`);
    assert.equal(p.postingKey, `bp:v2:${batchId}:${p.paymentId}`);
    assert.ok(p.membershipNumber && p.claimId && p.amount > 0);
  }
  assert.deepEqual(new Set(entries.map((e) => e.docNo)), new Set(postings.map((p) => p.docNo)), "ledger entries = posting states");
}
// A SIGKILLed client leaves its open transaction (and its write on the batch) on the server until
// transactionLifetimeLimitSeconds (60 s); the server then aborts it. The test aborts it at once instead.
async function abortOrphanTransactions() {
  const admin = mongoose.connection.db.admin();
  const ops = await admin.command({ currentOp: 1, $all: true, "transaction.parameters.txnNumber": { $exists: true } }).catch(() => ({ inprog: [] }));
  for (const op of ops.inprog || []) {
    if (op.lsid?.id) await admin.command({ killSessions: [{ id: op.lsid.id }] }).catch(() => {});
  }
}
function runKilledChild(killAt) {
  const env = { ...process.env, CHILD_DB_URL: localDb, KILL_AT: killAt };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_LEDGER_DIR;
  return new Promise((resolve) => {
    const child = spawnChild(process.execPath, [childScript], { env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code, signal) => resolve({ code, signal, err }));
  });
}
async function withLease(ms, fn) {
  const was = process.env.BATCH_PROCESS_LEASE_MS;
  process.env.BATCH_PROCESS_LEASE_MS = String(ms);
  try {
    return await fn();
  } finally {
    if (was === undefined) delete process.env.BATCH_PROCESS_LEASE_MS;
    else process.env.BATCH_PROCESS_LEASE_MS = was;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// a guarded retry that is due now (as if its delay had passed)
const makeRetryDue = (id) => BatchDetail.collection.updateOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { $set: { recoveryNotBefore: new Date(Date.now() - 1000) } });
async function assertWaitingForRetry(id, attempt) {
  const w = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
  assert.equal(w.batchStatus, "processing_in_progress", "stays processing_in_progress (refused by earlier images' queue endpoint)");
  assert.equal(w.recoveryState, "pending");
  // waiting for retry `attempt`: attempts are counted when a retry begins (owner 2026-12-31), so attempt - 1 began
  assert.equal(w.recoveryAttempts, attempt - 1);
  assert.equal(w.recoveryKind, "interruption");
  assert.match(String(w.processingClaimId), /^recovery-/, "the dead worker's claim is revoked");
  assert.ok(w.recoveryNotBefore > new Date(), "controlled delay");
  assert.equal(w.processingFailedAt, null);
  assert.equal(w.recoveryHistory.length, attempt);
  return w;
}

// Protocol 2 (permanent posting protection): each payment's posting state, ledger entry, balance roll-up and
// event commit in ONE transaction, so whatever the crash point, every ledger entry of the batch has its
// posting state (same docNo) and the reverse, and nothing is half-written. [killAt, posted]
for (const [killAt, posted] of [
  ["before-posting", 0],
  // killed right after the GL write, inside the transaction: none of it committed
  ["after-ledger-write", 0],
  // the first payment committed; killed while the second was being posted
  ["during-posting", 1],
  ["after-posting", 3],
]) {
  test(`restart ${killAt.replace(/-/g, " ")}: a guarded retry is scheduled (not frozen), the next batch proceeds, and the retry completes the batch with every payment posted exactly once`, { skip }, async () => {
    await settleOtherBatches();
    const ref = `BR-KILL-${killAt.toUpperCase()}`;
    const id = await batchOf(ref, `kill-${killAt}`, 2); // 3 payments
    assert.equal((await processBatch(id)).status, 202);
    const out = await runKilledChild(killAt);
    assert.equal(out.signal, "SIGKILL", `child should be killed (code ${out.code}): ${out.err}`);
    await abortOrphanTransactions(); // what the server does to a dead client's open transaction
    const dead = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
    assert.equal(dead.batchStatus, "processing_in_progress");
    assert.ok(dead.processingClaimId);
    assert.equal(dead.postingProtocol, 2);
    assert.equal(await batchGl(ref), posted);
    await assertPostingStateMatchesLedger(id, ref, posted);
    // whatever the crash point: member balances equal the ledger, and each entry has its event queued
    await assertLedgerMatchesBalances();
    const entries = await GL.find({ tenantId: TA, memo: { $regex: `Ref: ${ref}( |$)` } }).select("docNo").lean();
    assert.equal(await OutboxEvent.countDocuments({ eventKey: { $in: entries.map((e) => `journal.created:${TA}:${e.docNo}`) } }), entries.length);

    // an independent batch queued behind the stranded one
    const nextRef = `BR-AFTER-${killAt.toUpperCase()}`;
    const nextId = await batchOf(nextRef, `after-${killAt}`, 0);
    assert.equal((await processBatch(nextId)).status, 202);

    // within the lease the stranded batch is not classified (it might still be alive)
    assert.deepEqual(await recoverInterruptedBatches(), []);
    // the restarted service: once there is no progress for longer than the lease, its cron schedules a
    // guarded retry (attempt 1 of 3, delayed) and goes on with the next batch while the retry waits
    await withLease(30, async () => {
      await sleep(60);
      await cronTick();
    });
    await assertWaitingForRetry(id, 1);
    assert.equal(await batchGl(ref), posted, "not resumed before its delay");
    await assertPostingStateMatchesLedger(id, ref, posted);
    assert.equal((await BatchDetail.findOne({ _id: nextId, tenantId: TA }).lean()).batchStatus, "processed", "the waiting retry does not hold the queue");
    assert.equal(await batchGl(nextRef), 1);
    // a CRM process request or a duplicate delivery cannot start it: it is not pending, not queued
    assert.equal((await processBatch(id)).status, 400);
    assert.equal((await runBatchProcessing(String(id), TA, {})).success, false);
    await cronTick(); // not due yet
    assert.equal(await batchGl(ref), posted);

    // the retry is due: reconciled with the ledger first, then completed; every payment exactly once
    await makeRetryDue(id);
    await cronTick();
    const done = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
    assert.equal(done.batchStatus, "processed", JSON.stringify([done.processingFailureReason, done.recoveryHistory]));
    assert.equal(done.recoveryState, null);
    assert.equal(done.processingFailedAt, null);
    assert.equal(done.recoveryAttempts, 1);
    assert.equal(await batchGl(ref), 3, "each of the 3 payments once");
    await assertPostingStateMatchesLedger(id, ref, 3);
    await assertLedgerMatchesBalances();
    const all = await GL.find({ tenantId: TA, memo: { $regex: `Ref: ${ref}( |$)` } }).select("docNo").lean();
    assert.equal(await OutboxEvent.countDocuments({ eventKey: { $in: all.map((e) => `journal.created:${TA}:${e.docNo}`) } }), 3, "one event per entry");
    await cronTick();
    assert.equal(await batchGl(ref), 3);
  });
}

// Deterministic (no timing): each payment's ledger write is held until the test has run the classifier.
// The batch started an hour ago, but its last progress is recent, so it is never classified.
test("a worker that keeps posting is never classified, however long ago its batch started", { skip }, async () => {
  await settleOtherBatches();
  const ref = "BR-SLOW";
  const id = await batchOf(ref, "slow", 3); // 4 payments
  assert.equal((await processBatch(id)).status, 202);
  const realCreate = GL.create.bind(GL);
  const arrivals = [];
  const releases = [];
  // per payment (docNo), not per call: the ledger transaction may be re-run after a transient error
  const docNoOf = (a) => (Array.isArray(a[0]) ? a[0][0] : a[0])?.docNo;
  const held = new Set();
  GL.create = async (...a) => {
    if (!held.has(docNoOf(a))) {
      held.add(docNoOf(a));
      if (held.size === 1) {
        // the batch "started an hour ago": written in the worker's own transaction (protocol 2 holds the
        // batch document in that transaction, so a write from outside would wait for it)
        await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { processingStartedAt: new Date(Date.now() - 3600 * 1000) } }, { session: a[1]?.session });
      }
      await new Promise((release) => {
        releases.push(release);
        arrivals.shift()?.();
      });
    }
    return realCreate(...a);
  };
  const arrived = () => new Promise((r) => arrivals.push(r));
  const leaseMs = 60 * 1000;
  try {
    let next = arrived();
    const run = cronTick();
    for (let k = 0; k < 4; k += 1) {
      await next;
      const b = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
      if (k > 0) assert.ok(Date.now() - new Date(b.processingStartedAt).getTime() > 3000 * 1000, "it started an hour ago");
      // just within the lease of its last progress (an hour after it started)
      const justWithin = new Date(new Date(b.processingProgressAt).getTime() + leaseMs - 1);
      assert.deepEqual(await recoverInterruptedBatches({ now: justWithin, leaseMs }), [], `payment ${k + 1}`);
      next = arrived();
      releases.shift()();
    }
    await run;
  } finally {
    GL.create = realCreate;
  }
  const b = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
  assert.equal(b.batchStatus, "processed");
  assert.equal(await batchGl(ref), 4);
  await assertPostingStateMatchesLedger(id, ref, 4);
  assert.equal(b.processedTransactions, 4);
  assert.equal(b.requiresReconciliation, false);
});

test("a journal event that fails to publish after the ledger write: each payment committed with its posting state, and the worker still makes progress", { skip }, async () => {
  await settleOtherBatches();
  const { publisher } = await import("../rabbitMQ/index.js");
  const ref = "BR-PUBFAIL";
  const id = await batchOf(ref, "pubfail", 2); // 3 payments
  assert.equal((await processBatch(id)).status, 202);
  const realPublish = publisher.publish;
  publisher.publish = async () => {
    throw new Error("simulated broker failure");
  };
  try {
    await cronTick();
  } finally {
    publisher.publish = realPublish;
  }
  const b = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
  const entries = await GL.find({ tenantId: TA, memo: { $regex: `Ref: ${ref}( |$)` } }).select("docNo").lean();
  assert.equal(entries.length, 3, "the ledger entries were written");
  await assertPostingStateMatchesLedger(id, ref, 3);
  // permanent posting protection: the journal event is queued in the outbox with the entry (same
  // transaction), so a broker failure no longer fails the payment (before: 3 reported failed although
  // their entries existed); the events stay PENDING until the broker is back
  assert.equal(b.batchStatus, "processed");
  assert.equal(b.failedTransactions, 0);
  const queued = await OutboxEvent.find({ eventKey: { $in: entries.map((e) => `journal.created:${TA}:${e.docNo}`) } }).lean();
  assert.equal(queued.length, 3);
  assert.ok(queued.every((q) => q.status === "PENDING"));
  await assertLedgerMatchesBalances();
});

test("a hung worker gets a guarded retry; when it wakes it posts nothing more (its claim was revoked, its transaction aborted) and cannot overwrite the outcome; the retry completes the batch once", { skip }, async () => {
  await settleOtherBatches();
  const ref = "BR-HUNG";
  const id = await batchOf(ref, "hung", 2); // 3 payments
  assert.equal((await processBatch(id)).status, 202);
  const nextRef = "BR-AFTER-HUNG";
  const realCreate = GL.create.bind(GL);
  let n = 0;
  let wake;
  const gate = new Promise((r) => (wake = r));
  let reachedHang;
  const hanging = new Promise((r) => (reachedHang = r));
  // n = distinct payments (docNos) reaching their GL write, not calls (a transaction may be re-run)
  const seen = new Set();
  GL.create = async (...a) => {
    const d = (Array.isArray(a[0]) ? a[0][0] : a[0])?.docNo;
    const first = !seen.has(d);
    seen.add(d);
    n = seen.size;
    if (n === 2 && first) {
      reachedHang();
      await gate; // the worker hangs as it posts the second payment
    }
    return realCreate(...a);
  };
  let firstRun;
  try {
    firstRun = cronTick();
    await hanging;
    assert.equal(await batchGl(ref), 1);
    const nextId = await batchOf(nextRef, "after-hung", 0);
    assert.equal((await processBatch(nextId)).status, 202);
    // protocol 2: the hung payment's transaction holds the batch document. The server aborts a transaction
    // after transactionLifetimeLimitSeconds (60 s, well inside the 5-min lease); the test does it at once.
    await abortOrphanTransactions();
    await withLease(30, async () => {
      await sleep(60);
      // the same service's next tick: classifies the hung batch, then runs the next one
      await cronTick();
    });
    await assertWaitingForRetry(id, 1);
    assert.equal((await BatchDetail.findOne({ _id: nextId, tenantId: TA }).lean()).batchStatus, "processed", "the queue was not blocked");
    assert.equal(await batchGl(nextRef), 1);
    // the hung worker wakes
    wake();
    await firstRun;
  } finally {
    GL.create = realCreate;
  }
  const after = await assertWaitingForRetry(id, 1);
  assert.equal(after.recoveryHistory.length, 1, "the late worker did not overwrite the classification");
  assert.equal(await batchGl(ref), 1, "the payment in flight did not post (its transaction was aborted, and its claim was gone); the third never did");
  await assertPostingStateMatchesLedger(id, ref, 1);
  assert.equal(after.processedTransactions, 0, "progress counters were not overwritten");
  // the retry: the posted payment is replayed by its key, the other two are posted once
  await makeRetryDue(id);
  await cronTick();
  assert.equal((await BatchDetail.findOne({ _id: id, tenantId: TA }).lean()).batchStatus, "processed");
  assert.equal(await batchGl(ref), 3);
  await assertPostingStateMatchesLedger(id, ref, 3);
  await assertLedgerMatchesBalances();
});

test("classification is a compare-and-set: concurrent classifiers classify a stale batch once, and an alert is logged", { skip }, async () => {
  await settleOtherBatches();
  const id = await batchOf("BR-STALE-CAS", "stale-cas", 0);
  await BatchDetail.updateOne(
    { _id: id, tenantId: TA },
    { $set: { batchStatus: "processing_in_progress", processingClaimId: "claim-old", processingProgressAt: new Date(Date.now() - 10 * 60 * 1000) } }
  );
  const all = (await Promise.all([1, 2, 3].map(() => recoverInterruptedBatches()))).flat();
  assert.equal(all.filter((c) => c.batchDetailId === String(id)).length, 1);
  assert.equal(all[0].alert, BATCH_INTERRUPTED_ALERT);
  // a batch stored by an older version (no claim, no progress field) is judged by processingStartedAt
  const legacy = await batchOf("BR-STALE-LEGACY", "stale-legacy", 0);
  await BatchDetail.updateOne(
    { _id: legacy, tenantId: TA },
    { $set: { batchStatus: "processing_in_progress", processingStartedAt: new Date(Date.now() - 10 * 60 * 1000) }, $unset: { processingClaimId: 1, processingProgressAt: 1 } }
  );
  const fresh = await batchOf("BR-FRESH-LEGACY", "fresh-legacy", 0);
  await BatchDetail.updateOne(
    { _id: fresh, tenantId: TA },
    { $set: { batchStatus: "processing_in_progress", processingStartedAt: new Date() }, $unset: { processingClaimId: 1, processingProgressAt: 1 } }
  );
  const got = (await recoverInterruptedBatches()).map((c) => c.batchDetailId);
  assert.ok(got.includes(String(legacy)) && !got.includes(String(fresh)), JSON.stringify(got));
  await BatchDetail.updateOne({ _id: fresh, tenantId: TA }, { $set: { batchStatus: "processed" } });
});

test("a failed batch's payments cannot be changed: exclude-payments and resolve-exception answer 409", { skip }, async () => {
  const id = await batchOf("BR-FROZEN", "frozen", 0);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: "failed", processingFailedAt: new Date() } });
  const paymentId = String((await BatchDetail.findOne({ _id: id, tenantId: TA }).lean()).batchPayments[0]._id);
  const bodies = {
    "exclude-payments": { paymentEntryIds: [paymentId] },
    "resolve-exception": { membershipNumber: MEMBER, exceptionMembershipNumber: "B00001" },
  };
  for (const route of Object.keys(bodies)) {
    const r = await fetch(`http://127.0.0.1:${port()}/api/batch-details/${route}/${id}`, {
      method: "POST",
      headers: { authorization: CRM_A, "content-type": "application/json" },
      body: JSON.stringify(bodies[route]),
    }).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
    assert.deepEqual([r.status, r.json?.code], [409, "BATCH_PROCESSING_FAILED"], `${route}: ${JSON.stringify(r.json)}`);
  }
});

// ---- P0 (owner 2026-12-29): resolve-exception moved exception rows into a batch's payments whatever its
// status (read, modify, save()). Now one conditional update: pending only (PENDING_BATCH), never a
// failed/marked or importing batch, and only while the batch still holds those exceptions.
const EXC_REF = "X-EXC-1";
async function batchWithException(ref, keyName, set = {}) {
  const id = await batchOf(ref, keyName, 0);
  await BatchDetail.updateOne(
    { _id: id, tenantId: TA },
    { $set: { batchExceptions: [{ fileRow: { membershipNumber: EXC_REF, valueForPeriodSelected: 777, rowIndex: 9 } }], ...set } }
  );
  return id;
}
const resolveException = (id) =>
  fetch(`http://127.0.0.1:${port()}/api/batch-details/resolve-exception/${id}`, {
    method: "POST",
    headers: { authorization: CRM_A, "content-type": "application/json" },
    body: JSON.stringify({ membershipNumber: MEMBER, exceptionMembershipNumber: EXC_REF }),
  }).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
const excRowsOf = async (id) => {
  const b = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
  return { payments: (b.batchPayments || []).length, exceptions: (b.batchExceptions || []).length };
};

test("resolve-exception refuses a queued, processing or processed batch and changes nothing", { skip }, async () => {
  for (const [n, status] of ["queued", "processing", "processing_in_progress", "processed", "Processed"].entries()) {
    const id = await batchWithException(`BR-EXC-S${n}`, `exc-s${n}`, { batchStatus: status });
    const before = await excRowsOf(id);
    const r = await resolveException(id);
    assert.deepEqual([r.status, r.json?.code], [409, "BATCH_NOT_PENDING"], `${status}: ${JSON.stringify(r.json)}`);
    assert.deepEqual(await excRowsOf(id), before, status);
    await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: "processed" } });
  }
});

test("resolve-exception on a pending batch moves the row once, also under concurrent requests", { skip }, async () => {
  const id = await batchWithException("BR-EXC-PENDING", "exc-pending");
  const before = await excRowsOf(id);
  const rs = await Promise.all([1, 2, 3].map(() => resolveException(id)));
  assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(rs.map((r) => [r.status, r.json?.code])));
  for (const r of rs.filter((x) => x.status !== 200)) assert.ok([404, 409].includes(r.status), JSON.stringify(r.json));
  assert.deepEqual(await excRowsOf(id), { payments: before.payments + 1, exceptions: 0 });
});

test("resolve-exception refuses while the batch's file is being imported", { skip }, async () => {
  const id = await batchWithException("BR-EXC-IMPORTING", "exc-importing", { fileImportStatus: "importing", fileImportStartedAt: new Date() });
  const before = await excRowsOf(id);
  const r = await resolveException(id);
  assert.deepEqual([r.status, r.json?.code], [503, "BATCH_IMPORT_IN_PROGRESS"], JSON.stringify(r.json));
  assert.deepEqual(await excRowsOf(id), before);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { fileImportStatus: "completed", batchStatus: "processed" } });
});

test("resolve-exception: a batch queued between the read and the update is not changed (the status is enforced in the update)", { skip }, async () => {
  const id = await batchWithException("BR-EXC-RACE", "exc-race");
  const before = await excRowsOf(id);
  // queue the batch right after the handler has read it (at its profile lookup)
  const realFindOne = BatchDetail.findOne;
  let raced = false;
  BatchDetail.findOne = function (...a) {
    const q = realFindOne.apply(this, a);
    if (!raced && String(a[0]?._id) === String(id) && a[0]?.isDeleted === false && !q._mongooseOptions?.lean) {
      raced = true;
      return q.then(async (doc) => {
        await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: "queued" } });
        return doc;
      });
    }
    return q;
  };
  let r;
  try {
    r = await resolveException(id);
  } finally {
    BatchDetail.findOne = realFindOne;
  }
  assert.ok(raced, "the race was staged");
  assert.deepEqual([r.status, r.json?.code], [409, "BATCH_NOT_PENDING"], JSON.stringify(r.json));
  assert.deepEqual(await excRowsOf(id), before);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: "processed" } });
});

test("resolve-exception works on an exception created by a real file import (its row carries an _id)", { skip }, async () => {
  const ref = "BR-EXC-REAL-IMPORT";
  const r1 = await create(fields({ referenceNumber: ref, idempotencyKey: key("exc-real") }), {
    file: xlsxFile([[MEMBER, "Example", "Alex", "Alex Example", 15.15], [EXC_REF, "Unknown", "Pat", "Pat Unknown", 7.77]]),
  });
  assert.ok(r1.id, r1.text);
  const b = await BatchDetail.findOne({ _id: r1.id, tenantId: TA }).lean();
  assert.equal(b.batchExceptions.length, 1, JSON.stringify(b.batchExceptions));
  assert.ok(b.batchExceptions[0]._id, "an imported exception row has an _id");
  const r = await resolveException(r1.id);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(await excRowsOf(r1.id), { payments: 2, exceptions: 0 });
  await BatchDetail.updateOne({ _id: r1.id, tenantId: TA }, { $set: { batchStatus: "processed" } });
});
// ---- P0 (owner 2026-12-29): POST /journal/process-batch posted arbitrary batch payments to the GL with
// no batch, status or claim. It had no consumer and was removed: batch payments reach the ledger only
// through the batch job. The caller here holds exactly the permission the route used to require.
test("POST /journal/process-batch is gone: a caller with accounts.journals:create gets 404 and no ledger or balance record is created", { skip }, async () => {
  const before = { gl: await GL.countDocuments({ tenantId: TA }), bal: await MaterializedBalance.countDocuments({ tenantId: TA }) };
  const bodies = [
    { paymentDate: "2026-03-09", batchPayments: [{ membershipNumber: MEMBER, valueForPeriodSelected: 1234 }] },
    { paymentDate: "2026-03-09", batchPayments: [{ fileRow: { membershipNumber: MEMBER, valueForPeriodSelected: 1234, rowIndex: 1 } }] },
  ];
  for (const body of bodies) {
    for (const extra of [{}, { "idempotency-key": `direct-${Math.random().toString(36).slice(2, 12)}` }]) {
      const r = await fetch(`http://127.0.0.1:${port()}/api/journal/process-batch`, {
        method: "POST",
        headers: { authorization: CRM_A, "content-type": "application/json", ...extra },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 404, await r.text());
    }
  }
  assert.deepEqual(
    { gl: await GL.countDocuments({ tenantId: TA }), bal: await MaterializedBalance.countDocuments({ tenantId: TA }) },
    before
  );
});

test("no direct batch posting remains: the handler and its separate posting function are not exported, and no route is registered", async () => {
  assert.equal(journal.processDeductionBatch, undefined);
  assert.equal(journal.runProcessDeductionBatchPayments, undefined);
  const { default: journalRoutes } = await import("../routes/journal.routes.js");
  const paths = journalRoutes.stack.filter((l) => l.route).map((l) => l.route.path);
  assert.ok(paths.length > 5, "the journal router was inspected");
  assert.ok(!paths.some((p) => /process-batch/i.test(String(p))), JSON.stringify(paths));
});

// ---- Intermittent 404 (found 2026-12-29 in a full run; fixed, not weakened): add-profile's push was
// refused because an import was running, the import finished before the handler read why, and every
// separate check then missed: 404 "not found" for an existing batch. Staged deterministically here.
test("add-profile: an import that finishes right after the push was refused does not give 404; the payment is added once", { skip }, async () => {
  const ref = "BR-ADD-IMPORT-RACE";
  const id = await batchOf(ref, "add-import-race", 0);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { fileImportStatus: "importing", fileImportStartedAt: new Date() } });
  const before = (await BatchDetail.findOne({ _id: id, tenantId: TA }).lean()).batchPayments.length;
  const realUpdateOne = BatchDetail.updateOne;
  let staged = false;
  BatchDetail.updateOne = async function (filter, ...rest) {
    const out = await realUpdateOne.call(this, filter, ...rest);
    if (!staged && String(filter?._id) === String(id) && filter?.["batchPayments.idempotencyKey"]?.$ne && out.modifiedCount === 0) {
      staged = true;
      // the import completes between the refused push and the handler's look at why
      await realUpdateOne.call(this, { _id: id, tenantId: TA }, { $set: { fileImportStatus: "completed" } });
    }
    return out;
  };
  let r;
  try {
    r = await addManual(id, ref, key("add-import-race-1"));
  } finally {
    BatchDetail.updateOne = realUpdateOne;
  }
  assert.ok(staged, "the race was staged");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const after = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
  assert.equal(after.batchPayments.length, before + 1);
  assert.equal(after.batchPayments.filter((p) => p.idempotencyKey === key("add-import-race-1")).length, 1);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: "processed" } });
});

test("add-profile: an import still running is 503 BATCH_IMPORT_IN_PROGRESS and nothing is added", { skip }, async () => {
  const ref = "BR-ADD-IMPORT-RUNNING";
  const id = await batchOf(ref, "add-import-running", 0);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { fileImportStatus: "importing", fileImportStartedAt: new Date() } });
  const before = (await BatchDetail.findOne({ _id: id, tenantId: TA }).lean()).batchPayments.length;
  const r = await addManual(id, ref, key("add-import-running-1"));
  assert.deepEqual([r.status, r.json?.code], [503, "BATCH_IMPORT_IN_PROGRESS"], JSON.stringify(r.json));
  assert.equal((await BatchDetail.findOne({ _id: id, tenantId: TA }).lean()).batchPayments.length, before);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { fileImportStatus: "completed", batchStatus: "processed" } });
});

// ---- P0 (owner 2026-12-29): exclude-payments checked "pending" in code, then save()d the whole batch,
// so a batch queued (or claimed) between the read and the save still had payments moved. Now one
// conditional update: still pending, not marked, not importing, and still holding every selected row.
const excludeRows = (id, paymentEntryIds) =>
  fetch(`http://127.0.0.1:${port()}/api/batch-details/exclude-payments/${id}`, {
    method: "POST",
    headers: { authorization: CRM_A, "content-type": "application/json" },
    body: JSON.stringify({ paymentEntryIds }),
  }).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
const exclRows = async (id) => {
  const b = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
  return { payments: b.batchPayments.map((p) => String(p._id)).sort(), exceptions: (b.batchExceptions || []).length };
};
const firstPaymentId = async (id) => String((await BatchDetail.findOne({ _id: id, tenantId: TA }).lean()).batchPayments[0]._id);

test("exclude-payments refuses a queued, processing or processed batch and changes nothing", { skip }, async () => {
  await settleOtherBatches();
  for (const [n, status] of ["queued", "processing", "processing_in_progress", "processed", "Processed"].entries()) {
    const id = await batchOf(`BR-EXCL-S${n}`, `excl-s${n}`, 1);
    await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: status } });
    const before = await exclRows(id);
    const r = await excludeRows(id, [before.payments[0]]);
    assert.deepEqual([r.status, r.json?.code], [400, "BATCH_NOT_PENDING"], `${status}: ${JSON.stringify(r.json)}`);
    assert.deepEqual(await exclRows(id), before, status);
    await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: "processed" } });
  }
});

test("exclude-payments on a pending batch moves the rows once, also under concurrent requests", { skip }, async () => {
  const id = await batchOf("BR-EXCL-PENDING", "excl-pending", 2); // 3 payments
  const before = await exclRows(id);
  const pid = before.payments[0];
  const rs = await Promise.all([1, 2, 3].map(() => excludeRows(id, [pid])));
  assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(rs.map((r) => [r.status, r.json?.code])));
  for (const r of rs.filter((x) => x.status !== 200)) assert.ok([400, 409].includes(r.status), JSON.stringify(r.json));
  const after = await exclRows(id);
  assert.deepEqual(after.payments, before.payments.filter((p) => p !== pid));
  assert.equal(after.exceptions, before.exceptions + 1);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: "processed" } });
});

test("exclude-payments refuses while the batch's file is being imported", { skip }, async () => {
  const id = await batchOf("BR-EXCL-IMPORTING", "excl-importing", 1);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { fileImportStatus: "importing", fileImportStartedAt: new Date() } });
  const before = await exclRows(id);
  const r = await excludeRows(id, [before.payments[0]]);
  assert.deepEqual([r.status, r.json?.code], [503, "BATCH_IMPORT_IN_PROGRESS"], JSON.stringify(r.json));
  assert.deepEqual(await exclRows(id), before);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { fileImportStatus: "completed", batchStatus: "processed" } });
});

test("exclude-payments: a batch queued between the read and the update is not changed (the status is enforced in the update)", { skip }, async () => {
  const id = await batchOf("BR-EXCL-RACE", "excl-race", 1);
  const before = await exclRows(id);
  const realFindOne = BatchDetail.findOne;
  let raced = false;
  BatchDetail.findOne = function (...a) {
    const q = realFindOne.apply(this, a);
    if (!raced && String(a[0]?._id) === String(id) && a[0]?.isDeleted === false && !q._mongooseOptions?.lean) {
      raced = true;
      return q.then(async (doc) => {
        await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: "queued" } });
        return doc;
      });
    }
    return q;
  };
  let r;
  try {
    r = await excludeRows(id, [before.payments[0]]);
  } finally {
    BatchDetail.findOne = realFindOne;
  }
  assert.ok(raced, "the race was staged");
  assert.deepEqual([r.status, r.json?.code], [400, "BATCH_NOT_PENDING"], JSON.stringify(r.json));
  assert.deepEqual(await exclRows(id), before);
  await BatchDetail.updateOne({ _id: id, tenantId: TA }, { $set: { batchStatus: "processed" } });
});

test("exclude-payments: a batch stamped by the maintenance lock between the read and the update is not changed (the fence is in the update's own filter)", { skip }, async () => {
  const id = await batchOf("BR-EXCL-LOCKRACE", "excl-lockrace", 1);
  const before = await exclRows(id);
  const realFindOne = BatchDetail.findOne;
  let raced = false;
  BatchDetail.findOne = function (...a) {
    const q = realFindOne.apply(this, a);
    if (!raced && String(a[0]?._id) === String(id) && a[0]?.isDeleted === false && !q._mongooseOptions?.lean) {
      raced = true;
      return q.then(async (doc) => {
        // the lock's stamp lands after the handler read the batch unstamped (raw driver, as the lock writes it)
        await BatchDetail.collection.updateOne({ _id: doc._id }, { $set: { maintenanceLockId: "lock-race-test" } });
        return doc;
      });
    }
    return q;
  };
  let r;
  try {
    r = await excludeRows(id, [before.payments[0]]);
  } finally {
    BatchDetail.findOne = realFindOne;
  }
  assert.ok(raced, "the race was staged");
  assert.deepEqual([r.status, r.json?.code], [503, "BATCH_MAINTENANCE"], JSON.stringify(r.json));
  assert.deepEqual(await exclRows(id), before, "no payment moved");
  // control: apart from the stamp, the batch still satisfied every other condition of the update, so the fence alone refused it
  const raw = await BatchDetail.collection.findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
  assert.equal(raw.maintenanceLockId, "lock-race-test");
  assert.match(String(raw.batchStatus), /^\s*pending\s*$/i);
  assert.equal(raw.processingFailedAt ?? null, null);
  assert.ok(raw.batchPayments.some((p) => String(p._id) === before.payments[0]));
  await BatchDetail.collection.updateOne({ _id: raw._id }, { $set: { maintenanceLockId: null, batchStatus: "processed" } });
});

test("exclude-payments racing a process request: the job posts exactly the payments the batch held when queued, never an excluded one", { skip }, async () => {
  await settleOtherBatches();
  for (let round = 0; round < 5; round += 1) {
    const ref = `BR-EXCL-VS-PROC-${round}`;
    const id = await batchOf(ref, `excl-vs-proc-${round}`, 2); // 3 payments
    const pid = await firstPaymentId(id);
    const [ex, pr] = await Promise.all([excludeRows(id, [pid]), processBatch(id)]);
    assert.ok([200, 400].includes(ex.status), JSON.stringify(ex.json));
    assert.equal(pr.status, 202, JSON.stringify(pr.json));
    const queued = await BatchDetail.findOne({ _id: id, tenantId: TA }).lean();
    const held = queued.batchPayments.map((p) => String(p._id));
    // exclusion either happened (row gone) or was refused (row still there): never half
    assert.equal(held.includes(pid), ex.status !== 200);
    await cronTick();
    assert.equal(await batchGl(ref), held.length, `round ${round}: posted = payments held at queueing`);
  }
});
