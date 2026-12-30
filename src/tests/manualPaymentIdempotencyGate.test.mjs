// Manual Payment Entry and Create Batch Payment duplicate protection fail CLOSED until their unique
// indexes are confirmed (P0 fixes, 2026-12-28). Own file, so the module's readiness state starts fresh: the
// database is connected WITHOUT connectDB and already holds two records with the same
// (tenantId, scope, key), so the unique index cannot be built. Then add-profile must refuse (503,
// nothing stored); once the conflict is gone the next request builds and confirms the index and is
// accepted. Real router, throwaway mongod, fake PDP, stub profile-service; fictional data.
//
//   npm run test:node -- src/tests/manualPaymentIdempotencyGate.test.mjs
//
// Skips (does not fail) when no mongod is on PATH.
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

process.env.LOG_ROOT = process.env.LOG_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), "as-gate-"));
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
  mongodDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-gate-mongod-"));
  const port = await freePort();
  mongodProc = spawn("mongod", ["--dbpath", mongodDir, "--port", String(port), "--bind_ip", "127.0.0.1", "--quiet"], { stdio: "ignore" });
  return `mongodb://127.0.0.1:${port}/manual_payment_gate_test`;
}
const localDb = await startThrowawayMongod();
const skip = localDb ? false : "no mongod on PATH";

const mongoose = (await import("mongoose")).default;
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const { default: IdempotencyRecord } = await import("../models/idempotencyRecord.model.js");
const { default: GL } = await import("../models/glTransaction.model.js");
const { default: MaterializedBalance } = await import("../models/materializedBalance.model.js");
const journal = await import("../controllers/journal.controller.js");
const { ensureTenantChartOfAccounts } = await import("../services/coaProvisioning.service.js");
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

async function post(batchId, body, auth = CRM_A) {
  const res = await fetch(`http://127.0.0.1:${appServer.address().port}/api/batch-details/add-profile/${batchId}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: auth },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, code: json?.code ?? null, replayed: json?.replayed, text };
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

test.before(async () => {
  if (skip) return;
  for (let i = 0; i < 50; i += 1) {
    try { await mongoose.connect(localDb, { serverSelectionTimeoutMS: 500, autoIndex: false }); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
});

test("index not confirmed: 503 IDEMPOTENCY_STORE_UNAVAILABLE, nothing stored; accepted once it is built", { skip }, async () => {
  const fp = { batchDetailId: "x", membershipNumber: MEMBER, amountCents: 1 };
  await IdempotencyRecord.collection.insertMany([
    { tenantId: TA, scope: "batch.add-profile", key: "conflict-key-0001", fingerprint: fp, status: "pending" },
    { tenantId: TA, scope: "batch.add-profile", key: "conflict-key-0001", fingerprint: fp, status: "pending" },
  ]);
  const b = await newBatch();
  const r1 = await post(b.id, body(b, 1515, "gate-key-0000-0001"));
  assert.deepEqual([r1.status, r1.code], [503, "IDEMPOTENCY_STORE_UNAVAILABLE"], r1.text);
  assert.equal((await entries(b)).length, 0);
  assert.equal(await IdempotencyRecord.countDocuments({ key: "gate-key-0000-0001" }), 0);
  await IdempotencyRecord.collection.deleteOne({ key: "conflict-key-0001" });
  const r2 = await post(b.id, body(b, 1515, "gate-key-0000-0001"));
  assert.deepEqual([r2.status, r2.replayed], [200, false], r2.text);
  const idx = await IdempotencyRecord.collection.indexes();
  assert.ok(idx.some((i) => i.unique && JSON.stringify(i.key) === JSON.stringify({ tenantId: 1, scope: 1, key: 1 })));
  assert.equal((await entries(b)).length, 1);
});

test("batch creation: index not confirmed -> 503 IDEMPOTENCY_STORE_UNAVAILABLE, no batch; created once it is built", { skip }, async () => {
  const dup = { tenantId: TA, type: "deduction", batchDate: new Date("2026-01-01"), paymentDate: new Date("2026-01-01"), referenceNumber: "BR-CONFLICT", idempotencyKey: "conflict-batch-key-1", createdBy: "staff-1", isDeleted: false };
  await BatchDetail.collection.insertMany([{ ...dup }, { ...dup }]);
  const send = async () => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ type: "deduction", batchDate: "2026-03-01", paymentDate: "2026-03-05", referenceNumber: "BR-GATE", workLocation: "Example Hospital", description: "Example", idempotencyKey: "gate-batch-key-0001" })) fd.append(k, v);
    const r = await fetch(`http://127.0.0.1:${appServer.address().port}/api/batch-details`, { method: "POST", headers: { authorization: CRM_A }, body: fd });
    const text = await r.text();
    return { status: r.status, code: JSON.parse(text)?.code ?? null, text };
  };
  const r1 = await send();
  assert.deepEqual([r1.status, r1.code], [503, "IDEMPOTENCY_STORE_UNAVAILABLE"], r1.text);
  assert.equal(await BatchDetail.countDocuments({ tenantId: TA, referenceNumber: "BR-GATE" }), 0);
  await BatchDetail.collection.deleteOne({ referenceNumber: "BR-CONFLICT" });
  const r2 = await send();
  assert.equal(r2.status, 201, r2.text);
  const idx = await BatchDetail.collection.indexes();
  assert.ok(idx.some((i) => i.unique && JSON.stringify(i.key) === JSON.stringify({ tenantId: 1, idempotencyKey: 1 })));
  assert.equal(await BatchDetail.countDocuments({ tenantId: TA, referenceNumber: "BR-GATE" }), 1);
});
