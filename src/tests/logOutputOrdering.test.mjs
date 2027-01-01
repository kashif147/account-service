// Log output ordering (2027-01-01). Two intermittent full-suite failures seen while testing #79, both caused by the
// log destination, not by the code under test:
//  1. batchMaintenanceLock.test.mjs (real SIGTERM): the step lines came out as [..., "drained", "exit", "stop-relay",
//     "close-broker", "close-database"]. The pretty printer's SonicBoom was still writing a chunk asynchronously when
//     process.exit ran; its exit-time flushSync skips a chunk in flight and writes the later ones first (or the chunk
//     never lands). The default production destination is a SonicBoom too.
//  2. paymentMutationContainment.p5.test.mjs: a test "ran but was not reported". A log line written to fd 1 directly
//     (SonicBoom) landed inside a half-written node:test frame on a full pipe; the parent's parser read the frame's
//     declared length over the foreign bytes and dropped the result.
// Fix (config/logger.js): outside production the logger writes through process.stdout (one ordered stream), and the
// shutdown coordinator flushes the log before it exits. Each case reads the child's output slowly, like a busy runner,
// so the pipe fills. Controls (the previous logger.js / coordinator): the shutdown cases lost or reordered the steps
// (the "larger than the pipe" case deterministically, in both log destinations), case 2 put log lines inside blocks.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function runSlowlyRead(file, env, { holdMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    for (const k of ["MONGO_URI", "MONGODB_URI", "RABBIT_URL", "RABBITMQ_URL"]) delete childEnv[k];
    const child = spawn(process.execPath, [path.join(fixtures, file)], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    if (holdMs) {
      // not reading at all at first: the pipe fills and the child's writes stay in flight
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), holdMs);
    }
    child.stdout.on("data", (d) => {
      out += d;
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), 3);
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

const STEPS = ["stop-accepting", "stop-schedulers", "drain", "drained", "stop-relay", "close-broker", "close-database", "exit"];
const stepsOf = (log) => [...log.matchAll(/\[Shutdown\] step ([a-z-]+)|"msg":"\[Shutdown\] step ([a-z-]+)"/g)].map((m) => m[1] || m[2]);

for (const nodeEnv of ["development", "production"]) {
  test(`shutdown (${nodeEnv} log destination): every step line arrives, in order, before the process exits - 10 runs behind a burst of lines`, async () => {
    for (let run = 0; run < 10; run++) {
      const r = await runSlowlyRead("logShutdown.child.mjs", { NODE_ENV: nodeEnv, NOISE: String(150 + run * 40) });
      assert.equal(r.code, 0, r.err.slice(-2000));
      assert.deepEqual(stepsOf(r.out), STEPS, `run ${run}`);
    }
  });
}

for (const nodeEnv of ["development", "production"]) {
  test(`shutdown (${nodeEnv} log destination) while a line larger than the pipe is still being written: the steps come after it, whole and in order - 3 runs`, async () => {
    const BIG = 300000;
    for (let run = 0; run < 3; run++) {
      const r = await runSlowlyRead("logShutdown.child.mjs", { NODE_ENV: nodeEnv, NOISE: "20", BIG_LINE_BYTES: String(BIG) }, { holdMs: 500 });
      assert.equal(r.code, 0, r.err.slice(-2000));
      const bigAt = r.out.indexOf("Z".repeat(BIG));
      assert.ok(bigAt >= 0, `run ${run}: the big line arrived whole`);
      assert.deepEqual(stepsOf(r.out), STEPS, `run ${run}`);
      assert.ok(r.out.indexOf("step stop-accepting") > bigAt + BIG, `run ${run}: the steps came after the big line`);
    }
  });
}

test("a node:test child's log lines never land inside its stdout writes (the protocol frames) - 3 runs of 60 blocks, slowly read", async () => {
  for (let run = 0; run < 3; run++) {
    const r = await runSlowlyRead("logFrames.child.mjs", { NODE_ENV: "development", BLOCKS: "60" });
    assert.equal(r.code, 0, r.err.slice(-2000));
    const blocks = r.out.match(/<B\d{4}[^>]*>/g) || [];
    assert.equal(blocks.length, 60, `run ${run}: every block arrived`);
    const broken = blocks.filter((b) => !/^<B\d{4}A{200000}>$/.test(b));
    assert.equal(broken.length, 0, `run ${run}: ${broken.length} block(s) with foreign bytes inside`);
    assert.equal((r.out.match(/line \d+-\d+/g) || []).length, 60 * 25, `run ${run}: every log line arrived`);
  }
});

// Bounded flush (owner 2027-01-02, #82): shutdown must not hang on the log. A reader that NEVER reads (a stuck log
// collector): the pipe fills, the child's writes stay pending. The process must still exit, within the drain and flush
// budgets, whatever is lost. Control (the flush before this change): SonicBoom's flushSync retries EAGAIN forever,
// synchronously (the 1 s cap in flushLogs cannot interrupt it), and pino's own exit handler calls it again.
function runNeverRead(file, env, { killAfterMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    for (const k of ["MONGO_URI", "MONGODB_URI", "RABBIT_URL", "RABBITMQ_URL"]) delete childEnv[k];
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(fixtures, file)], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pause(); // never resumed
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const killer = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      clearTimeout(killer);
      child.stdout.destroy();
      resolve({ code, signal, ms: Date.now() - started, err });
    });
  });
}

for (const nodeEnv of ["development", "production"]) {
  test(`shutdown (${nodeEnv} log destination) with a log reader that never reads: the process still exits, bounded (drain 1 s + flush 1 s + start-up)`, async () => {
    // about 1.5 MB of lines: far more than a pipe holds
    const r = await runNeverRead("logShutdown.child.mjs", { NODE_ENV: nodeEnv, NOISE: "5000" });
    assert.equal(r.signal, null, `killed after ${r.ms} ms: the shutdown hung on the log (${r.err.slice(-500)})`);
    assert.equal(r.code, 0, r.err.slice(-2000));
    assert.ok(r.ms < 7000, `exit took ${r.ms} ms`);
  });
}
