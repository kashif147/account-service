// Shared setup for the ledger-transaction node:test files: a throwaway mongod (a single-node replica set
// through the test harness, unless TEST_MONGOD_STANDALONE=1 was set before it is spawned), a fresh
// database with the ledger indexes, and a provisioned chart of accounts for one fictional tenant.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

process.env.LOG_ROOT = process.env.LOG_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), "as-ledger-tx-"));
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.NOTIFICATION_SERVICE_URL = "";
process.env.PROFILE_SERVICE_URL = "http://profile.invalid";

export const TENANT = "cccccccccccccccccccccccc";

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });

// externalUrl: an already running throwaway replica set (the isolated rollback-image run, where no mongod
// binary exists); the database name is set on it, and only that database is dropped
export async function startLedgerDb(dbName, { externalUrl = null } = {}) {
  let dir = null;
  let proc = null;
  let uri;
  if (externalUrl) {
    const u = new URL(externalUrl);
    u.pathname = `/${dbName}`;
    uri = u.toString();
  } else {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-ledger-tx-mongod-"));
    const port = await freePort();
    proc = spawn("mongod", ["--dbpath", dir, "--port", String(port), "--bind_ip", "127.0.0.1", "--quiet"], { stdio: "ignore" });
    uri = `mongodb://127.0.0.1:${port}/${dbName}`;
  }
  const mongoose = (await import("mongoose")).default;
  for (let i = 0; i < 100; i += 1) {
    try {
      await mongoose.connect(uri, { serverSelectionTimeoutMS: 500, autoIndex: false });
      break;
    } catch (e) {
      if (i === 99) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  await mongoose.connection.db.dropDatabase();
  const models = {
    GL: (await import("../../models/glTransaction.model.js")).default,
    CoA: (await import("../../models/coa.model.js")).default,
    MatBal: (await import("../../models/materializedBalance.model.js")).default,
    OutboxEvent: (await import("../../models/outboxEvent.model.js")).default,
  };
  for (const M of Object.values(models)) await M.syncIndexes();
  const { ensureTenantChartOfAccounts } = await import("../../services/coaProvisioning.service.js");
  await ensureTenantChartOfAccounts(TENANT);
  const stop = async () => {
    if (!proc) {
      await mongoose.connection.db.dropDatabase().catch(() => {});
      await mongoose.disconnect().catch(() => {});
      return;
    }
    await mongoose.disconnect().catch(() => {});
    proc.kill("SIGTERM");
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* mongod still closing */
    }
  };
  // uri: for a child process that must use the same throwaway database (rollback compatibility)
  return { mongoose, models, stop, uri };
}

export const invoiceLines = (memberId, amount) => [
  { accountCode: "1400", dc: "D", amount, memberId, periodBucket: "current" },
  { accountCode: "4000", dc: "C", amount, revenueSubType: "fee" },
];
