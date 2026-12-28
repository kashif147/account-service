// Manual Payment Entry amount path (P0 release blocker, 2026-12-28): the amount a CRM user types,
// through POST /batch-details/add-profile/:id (addPaymentToBatch), the stored batch payment and
// runProcessBatchPayments, to the GL journal, against a REAL throwaway mongod (temp dbpath, random
// localhost port) and a stub profile-service on 127.0.0.1. Fictional tenant, member and batches; no
// credentials, no broker.
//
//   npm run test:node -- src/tests/manualPaymentAmountPath.test.mjs
//
// Skips (does not fail) when no mongod is on PATH.
//
// Monetary units today: the file import reads euros from the sheet and stores / posts cents
// (correct); addPaymentToBatch takes `amount` in EUROS and stores Math.round(amount * 100) cents;
// the CRM drawer (ManualPaymentEntryDrawer, pinned in the CRM's manualPaymentAmount.contract test)
// sends CENTS (`parseFloat(total) * 100`), so its entries are stored and posted 100 times too large.
// The "CRM drawer body" tests are `todo` until the contract fix: they assert the correct ledger
// value and report the defect without failing the run; the fix turns them into normal tests.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";

process.env.LOG_ROOT = process.env.LOG_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), "as-amount-path-"));
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.NOTIFICATION_SERVICE_URL = "";

const TENANT = "cccccccccccccccccccccccc";
const PROFILE_ID = "dddddddddddddddddddddddd";
const MEMBER = "B00099";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

// stub profile-service (lookup-by-membership): one fictional member
const PROFILE = {
  _id: PROFILE_ID,
  membershipNumber: MEMBER,
  personalInfo: { forename: "Alex", surname: "Example" },
  contactInfo: {},
  professionalDetails: {},
  preferences: {},
};
const profilePort = await freePort();
const profileSrv = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [PROFILE] }));
  });
});
await new Promise((r) => profileSrv.listen(profilePort, "127.0.0.1", r));
process.env.PROFILE_SERVICE_URL = `http://127.0.0.1:${profilePort}`;

let mongodProc = null;
let mongodDir = null;
async function startThrowawayMongod() {
  if (spawnSync("mongod", ["--version"]).status !== 0) return null;
  mongodDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-amount-mongod-"));
  const port = await freePort();
  mongodProc = spawn("mongod", ["--dbpath", mongodDir, "--port", String(port), "--bind_ip", "127.0.0.1", "--quiet"], { stdio: "ignore" });
  return `mongodb://127.0.0.1:${port}/manual_payment_amount_test`;
}
const localDb = await startThrowawayMongod();
const skip = localDb ? false : "no mongod on PATH";

const mongoose = (await import("mongoose")).default;
const { default: GL } = await import("../models/glTransaction.model.js");
const { default: BatchDetail } = await import("../models/batch.detail.model.js");
const journal = await import("../controllers/journal.controller.js");
const batchCtl = await import("../controllers/batch.detail.controller.js");
const batchSvc = await import("../services/batch.payment.process.service.js");
const { ensureTenantChartOfAccounts } = await import("../services/coaProvisioning.service.js");
const XLSX = (await import("xlsx")).default;

// [typed in the drawer, the euro total, the body `amount` the CRM drawer sends today, expected cents]
const CASES = [
  ["€0.01", "0.01", 1, 1],
  ["€1.00", "1.00", 100, 100],
  ["€10.10", "10.10", 1010, 1010],
  ["€15.15", "15.15", 1515, 1515],
  ["€100.00", "100.00", 10000, 10000],
  // Arrears 5.05 + Current 10.10: the drawer's float total times 100
  ["€5.05 + €10.10", "15.15", 1514.9999999999998, 1515],
];

function reqFor(extra = {}) {
  return {
    ctx: { tenantId: TENANT, userId: "staff-1" },
    tenantId: TENANT,
    user: { tenantId: TENANT, userType: "CRM", permissions: [], id: "staff-1" },
    headers: {},
    params: {},
    query: {},
    body: {},
    ...extra,
  };
}
function callController(fn, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); return this; },
    };
    Promise.resolve(fn(req, res)).catch(reject);
  });
}

const year = new Date().getFullYear();
let seq = 0;
const newBatch = (referenceNumber) =>
  BatchDetail.create({
    tenantId: TENANT,
    type: "deduction",
    batchDate: new Date(`${year}-03-01`),
    paymentDate: new Date(`${year}-03-01`),
    referenceNumber,
    description: `Example ${referenceNumber}`,
    createdBy: "staff-1",
    batchPayments: [],
  });
const storedCents = (pay) => pay.valueForPeriodSelected ?? pay.fileRow?.valueForPeriodSelected;
// post the batch's payments and return the journal's debit (clearing 1230) and credit totals
async function post(batchPayments) {
  const out = await journal.runProcessBatchPayments(new Date(`${year}-03-02`), batchPayments, "deduction", { tenantId: TENANT, userId: "staff-1" });
  assert.equal(out.failed, 0, JSON.stringify(out.errors));
  const txns = await GL.find({ tenantId: TENANT, _id: { $in: out.results.map((r) => r.id) } }).lean();
  const entries = txns.flatMap((t) => t.entries);
  const sum = (dc) => entries.filter((e) => e.dc === dc).reduce((a, e) => a + e.amount, 0);
  return { debit: sum("D"), credit: sum("C"), debitCodes: [...new Set(entries.filter((e) => e.dc === "D").map((e) => e.accountCode))] };
}
async function manualEntry(amount) {
  const ref = `BR-M${++seq}`;
  const batch = await newBatch(ref);
  const r = await callController(
    batchCtl.addPaymentToBatch,
    reqFor({ params: { batchDetailId: String(batch._id) }, body: { membershipNumber: MEMBER, memberName: "Alex Example", badgeReferenceNumber: ref, amount } }),
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const saved = await BatchDetail.findOne({ _id: batch._id, tenantId: TENANT }).lean();
  assert.equal(saved.batchPayments.length, 1);
  return { stored: storedCents(saved.batchPayments[0]), ...(await post(saved.batchPayments)) };
}

test.before(async () => {
  if (skip) return;
  for (let i = 0; i < 50; i += 1) {
    try {
      await mongoose.connect(localDb, { serverSelectionTimeoutMS: 500, autoIndex: false });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  await mongoose.connection.db.dropDatabase();
  await GL.syncIndexes();
  await ensureTenantChartOfAccounts(TENANT);
});

test.after(async () => {
  await mongoose.disconnect().catch(() => {});
  await new Promise((r) => profileSrv.close(r));
  if (mongodProc) mongodProc.kill("SIGTERM");
  if (mongodDir) fs.rmSync(mongodDir, { recursive: true, force: true });
});

for (const [label, euros, , cents] of CASES.slice(0, 5)) {
  test(`file import ${label}: stored and posted as ${cents} cents`, { skip }, async () => {
    const ref = `BR-F${++seq}`;
    const batch = await newBatch(ref);
    const ws = XLSX.utils.aoa_to_sheet([["Membership No", "Last Name", "First Name", "Full Name", "Value"], [MEMBER, "Example", "Alex", "Alex Example", euros]]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const doc = await BatchDetail.findOne({ _id: batch._id, tenantId: TENANT });
    await batchSvc.processBatchDetailWithBuffer(doc, XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), TENANT, reqFor());
    const saved = await BatchDetail.findOne({ _id: batch._id, tenantId: TENANT }).lean();
    assert.equal(saved.batchPayments.length, 1);
    assert.equal(storedCents(saved.batchPayments[0]), cents);
    const p = await post(saved.batchPayments);
    assert.deepEqual([p.debit, p.credit, p.debitCodes], [cents, cents, ["1230"]]);
  });
}

for (const [label, euros, , cents] of CASES) {
  test(`API amount in euros (the backend's contract today) ${label}: stored and posted as ${cents} cents`, { skip }, async () => {
    const p = await manualEntry(euros);
    assert.deepEqual([p.stored, p.debit, p.credit, p.debitCodes], [cents, cents, cents, ["1230"]]);
  });
}

for (const [label, , sent, cents] of CASES) {
  test(
    `CRM drawer body today (amount ${sent}) ${label}: must post ${cents} cents`,
    { skip, todo: skip ? undefined : "P0: the drawer sends cents, the API reads euros (stored and posted 100 times too large)" },
    async () => {
      const p = await manualEntry(sent);
      assert.deepEqual([p.stored, p.debit, p.credit], [cents, cents, cents]);
    },
  );
}
