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
// so the pipe fills. Controls (the previous logger.js / coordinator): case 1 lost or reordered the steps, case 2 put
// log lines inside blocks.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function runSlowlyRead(file, env) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    for (const k of ["MONGO_URI", "MONGODB_URI", "RABBIT_URL", "RABBITMQ_URL"]) delete childEnv[k];
    const child = spawn(process.execPath, [path.join(fixtures, file)], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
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
