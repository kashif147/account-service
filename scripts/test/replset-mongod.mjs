// Throwaway mongod as a single-node REPLICA SET, for every node:test child (loaded by the preload,
// scripts/test/node-test-setup.mjs). Ledger postings run in multi-document transactions (permanent
// posting protection, docs/design/BATCH_POSTING_PERMANENT_FIX.md), which a standalone mongod cannot
// run, and posting fails closed without them. Test files keep starting their own throwaway mongod
// exactly as before; this module:
//   - adds `--replSet rs0` when a test spawns `mongod` (loopback only; any other command untouched),
//     and starts the replica-set initiation for that port in the background;
//   - makes mongoose.connect to that loopback port wait for the node to be a writable primary and
//     connect with directConnection=true.
// Nothing deployed is affected: only `mongod` processes spawned by a test child, on 127.0.0.1.
import childProcess from "node:child_process";
import { syncBuiltinESMExports, createRequire } from "node:module";

const REPL_SET = "rs0";
const ready = new Map(); // port -> Promise<void>

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function initiate(port, mongo) {
  const uri = `mongodb://127.0.0.1:${port}/?directConnection=true`;
  const deadline = Date.now() + 60_000;
  let lastErr = null;
  while (Date.now() < deadline) {
    let client;
    try {
      client = new mongo.MongoClient(uri, { serverSelectionTimeoutMS: 1000 });
      await client.connect();
      const admin = client.db("admin");
      try {
        await admin.command({ replSetInitiate: { _id: REPL_SET, members: [{ _id: 0, host: `127.0.0.1:${port}` }] } });
      } catch (e) {
        if (e.codeName !== "AlreadyInitialized") throw e;
      }
      for (;;) {
        const h = await admin.command({ hello: 1 });
        if (h.isWritablePrimary) return;
        if (Date.now() > deadline) throw new Error("replica set did not elect a primary in time");
        await new Promise((r) => setTimeout(r, 100));
      }
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      await client?.close().catch(() => {});
    }
  }
  throw new Error(`throwaway mongod on port ${port}: replica set not ready (${lastErr?.message})`);
}

export function installReplSetMongod() {
  const require = createRequire(import.meta.url);
  const mongoose = require("mongoose");
  const mongo = mongoose.mongo;

  const realSpawn = childProcess.spawn;
  childProcess.spawn = function patchedSpawn(command, args, options) {
    // TEST_MONGOD_STANDALONE=1 (set by a test before it spawns) keeps that mongod standalone: the
    // fail-closed test proves posting refuses to run without transactions
    if (command === "mongod" && Array.isArray(args) && !args.includes("--replSet") && process.env.TEST_MONGOD_STANDALONE !== "1") {
      const bind = argValue(args, "--bind_ip");
      const port = argValue(args, "--port");
      if (bind === "127.0.0.1" && port) {
        const child = realSpawn.call(this, command, [...args, "--replSet", REPL_SET], options);
        const p = initiate(port, mongo);
        p.catch(() => {}); // surfaced by the connect that awaits it
        ready.set(String(port), p);
        return child;
      }
    }
    return realSpawn.apply(this, arguments);
  };
  syncBuiltinESMExports();

  const realConnect = mongoose.connect.bind(mongoose);
  mongoose.connect = async function patchedConnect(uri, ...rest) {
    const m = typeof uri === "string" ? uri.match(/^mongodb:\/\/127\.0\.0\.1:(\d+)(\/[^?]*)?(\?.*)?$/) : null;
    if (m && ready.has(m[1])) {
      await ready.get(m[1]);
      const sep = m[3] ? "&" : "?";
      if (!/directConnection=/.test(uri)) uri = `${uri}${sep}directConnection=true`;
    }
    return realConnect(uri, ...rest);
  };
}
