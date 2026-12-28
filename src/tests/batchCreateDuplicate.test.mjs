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
const { default: app } = await import("../app.js");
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
  return { status: res.status, code: json?.code ?? null, replayed: json?.replayed, id: json?.data?._id ?? null, data: json?.data, text };
}
const count = (tenantId = TA, extra = {}) => BatchDetail.countDocuments({ tenantId, ...extra });
const key = (n) => `batch-key-${n}-0000-0000`;

test.before(async () => {
  if (skip) return;
  for (let i = 0; i < 50; i += 1) {
    try { await connectDB(localDb, { autoIndex: false }); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
});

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

test("separate batches with identical details (new keys) are both created", { skip }, async () => {
  const a = await create(fields({ referenceNumber: "BR-TWIN", idempotencyKey: key("twin-1") }));
  const b = await create(fields({ referenceNumber: "BR-TWIN", idempotencyKey: key("twin-2") }));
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
    await BatchDetail.create({ tenantId: TA, type: "deduction", batchDate: new Date("2026-01-01"), paymentDate: new Date("2026-01-01"), referenceNumber: "BR-LEGACY-ROW", createdBy: "staff-1" });
  }
  assert.equal(await count(TA, { referenceNumber: "BR-LEGACY-ROW" }), 2);
});
