// The node:test harness runs every throwaway mongod as a single-node replica set
// (scripts/test/replset-mongod.mjs): transactions must really commit and abort here, or the posting
// protection tests prove nothing. Fails (never skips) without mongod: the financial suite is a gate.
import test, { after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

const mongoose = (await import("mongoose")).default;
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const port = await freePort();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-harness-"));
const proc = spawn("mongod", ["--dbpath", dir, "--port", String(port), "--bind_ip", "127.0.0.1", "--quiet"], { stdio: "ignore" });
await mongoose.connect(`mongodb://127.0.0.1:${port}/rs-harness`);
after(async () => {
  await mongoose.disconnect().catch(() => {});
  proc.kill("SIGTERM");
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* closing */ }
});

test("a mongod spawned by a test is a single-node replica set with a writable primary", async () => {
  const h = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.equal(h.setName, "rs0");
  assert.equal(h.isWritablePrimary, true);
});

test("transactions commit atomically and abort leaving nothing", async () => {
  const c = mongoose.connection.db.collection("harness");
  const s = await mongoose.startSession();
  await s.withTransaction(async () => {
    await c.insertOne({ k: "a" }, { session: s });
    await c.insertOne({ k: "b" }, { session: s });
  });
  assert.equal(await c.countDocuments({ k: { $in: ["a", "b"] } }), 2);
  await assert.rejects(
    s.withTransaction(async () => {
      await c.insertOne({ k: "c" }, { session: s });
      throw new Error("abort on purpose");
    }),
    /abort on purpose/
  );
  assert.equal(await c.countDocuments({ k: "c" }), 0);
  await s.endSession();
});
