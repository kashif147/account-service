#!/usr/bin/env node
// Broker-side test of the shutdown drain with message handlers IN PROGRESS (owner 2026-12-31: "test broker shutdown
// with an actual message handler in progress, including timeout, redelivery and potential duplicate side effects").
//
// Isolation: a THROWAWAY RabbitMQ container started here (local image only, nothing pulled; port published on
// 127.0.0.1 only; a user and password generated for this run, never printed), removed at the end. Never a shared,
// DEV or UAT broker. The consumer processes are scripts/test/consumer-drain-broker/child.mjs (real middleware
// consumer, this service's drain, the real shutdown coordinator); the handler is fictional and records its side
// effects in a file. Queue counts come from `rabbitmqctl list_queues` inside the throwaway container.
//
// Scenarios (each prints PASS / FAIL; exit 0 only if all pass):
//   1 in-flight handler finishes inside the drain: acked before the connection closes, no redelivery; a message
//     published after stop-consuming is not taken by the stopping process and is handled once after the restart
//   2 drain timeout with the side effect done but the ack pending, NON-idempotent handler: exit 1, the message is
//     redelivered and the side effect happens TWICE (expected: shows what a redelivery means)
//   3 the same with an IDEMPOTENT handler (as the batch trigger's claim compare-and-set): redelivered, effect once
//   4 a failed message waiting for its retry at the stop: republished by flush-retries, handled after the restart
//   5 the same without the drain (the middleware as it is): the retry is lost (the gap C closes)
//   6 a handler failing while the process stops: nacked with requeue, handled once after the restart
//
// Usage: node scripts/test/consumer-drain-broker.mjs --broker-image <local rabbitmq image> --out <evidence dir>
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import amqplib from "amqplib";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : ""; };
const image = opt("broker-image");
const out = opt("out");
if (!image || !out) { console.error("usage: --broker-image <local image> --out <dir>"); process.exit(2); }
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => execFileSync("docker", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const log = [];
const say = (s) => { console.log(s); log.push(s); };

const name = `ps-drain-broker-${crypto.randomBytes(4).toString("hex")}`;
const user = `u${crypto.randomBytes(6).toString("hex")}`;
const pass = crypto.randomBytes(18).toString("base64url");
try { docker("image", "inspect", image); } catch { console.error("broker image not present locally (nothing is pulled)"); process.exit(2); }

let url;
const results = [];
try {
  docker("run", "-d", "--rm", "--name", name, "--label", "drain.test=1", "-p", "127.0.0.1::5672",
    "-e", `RABBITMQ_DEFAULT_USER=${user}`, "-e", `RABBITMQ_DEFAULT_PASS=${pass}`, image);
  for (let i = 0; ; i += 1) {
    if (i > 120) throw new Error("throwaway broker did not start");
    let logs = "";
    try { logs = execFileSync("docker", ["logs", name], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch {}
    if (/Server startup complete/.test(logs)) break;
    await sleep(1000);
  }
  const port = docker("port", name, "5672/tcp").split("\n")[0].split(":").pop();
  url = `amqp://${user}:${encodeURIComponent(pass)}@127.0.0.1:${port}`;
  say(`broker: throwaway ${image} on 127.0.0.1 (generated credentials)`);

  const counts = (queue) => {
    const rows = docker("exec", "-u", "rabbitmq", name, "rabbitmqctl", "list_queues", "-q", "--no-table-headers", "name", "messages_ready", "messages_unacknowledged");
    const row = rows.split("\n").map((r) => r.trim().split(/\s+/)).find((r) => r[0] === queue);
    return row ? { ready: Number(row[1]), unacked: Number(row[2]) } : { ready: 0, unacked: 0 };
  };
  const pub = async (id) => {
    const c = await amqplib.connect(url);
    const ch = await c.createConfirmChannel();
    await ch.assertExchange("drain.test", "topic", { durable: false });
    ch.publish("drain.test", "drain.test.msg", Buffer.from(JSON.stringify({ eventType: "drain.test.v1", eventId: id })), { persistent: true });
    await ch.waitForConfirms();
    await c.close();
  };
  let childSeq = 0;
  const startChild = (queue, effects, env = {}) => {
    const child = spawn(process.execPath, [path.join(here, "consumer-drain-broker", "child.mjs")], {
      env: { PATH: process.env.PATH, NODE_ENV: "test", RABBIT_URL: url, DRAIN_TEST_QUEUE: queue, DRAIN_TEST_EFFECTS: effects, LOG_LEVEL: "info", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.output = "";
    child.stdout.on("data", (d) => { child.output += d; });
    child.stderr.on("data", (d) => { child.output += d; });
    childSeq += 1;
    const logFile = path.join(out, `child-${childSeq}-${queue}.shutdown.log`);
    child.exited = new Promise((r) => child.on("exit", (code) => {
      // only the coordinator's lines are kept (no connection strings)
      fs.writeFileSync(logFile, child.output.split("\n").filter((l) => l.includes("[Shutdown]") || l.includes("[drain-child]")).join("\n") + "\n");
      r(code);
    }));
    return child;
  };
  const waitFor = async (fn, ms, what) => {
    const end = Date.now() + ms;
    for (;;) { if (await fn()) return; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(50); }
  };
  const ready = (c) => waitFor(() => c.output.includes("[drain-child] ready"), 20000, "child ready");
  const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean) : []);
  const n = (f, re) => lines(f).filter((l) => re.test(l)).length;
  const steps = (c) => [...c.output.matchAll(/\[Shutdown\] step ([a-z-]+)/g)].map((m) => m[1]);
  const check = (scenario, cond, detail) => { results.push({ scenario, ok: !!cond, detail }); say(`${cond ? "PASS" : "FAIL"} ${scenario}: ${detail}`); };
  const stopAndWait = async (c) => { c.kill("SIGTERM"); return c.exited; };
  let qn = 0;
  const fresh = () => { qn += 1; const q = `drain.test.q${qn}`; const f = path.join(out, `effects-${qn}.txt`); fs.rmSync(f, { force: true }); return { q, f }; };

  // 1
  {
    const { q, f } = fresh();
    const c = startChild(q, f, { DRAIN_TEST_HANDLER_MS: "1500" });
    await ready(c);
    await pub("m1");
    await waitFor(() => n(f, /^start m1 /) === 1, 10000, "m1 started");
    const during = counts(q);
    c.kill("SIGTERM");
    await waitFor(() => steps(c).includes("drain"), 5000, "drain step");
    await pub("m2");
    await sleep(300);
    const afterStop = counts(q);
    const code = await c.exited;
    const final = counts(q);
    const ord = steps(c);
    check("1 in-flight handler finishes in the drain",
      during.unacked === 1 && code === 0 && n(f, /^end m1$/) === 1 && n(f, /m2/) === 0 && final.unacked === 0 && final.ready === 1 && ord.indexOf("stop-consuming") < ord.indexOf("drain") && ord.indexOf("drained") < ord.indexOf("close-broker"),
      `unacked during handler ${during.unacked}; m2 after stop-consuming: ready ${afterStop.ready} (not taken); exit ${code}; m1 ends ${n(f, /^end m1$/)}; after exit ready ${final.ready} unacked ${final.unacked}; steps ${ord.join(" ")}`);
    const r = startChild(q, f);
    await ready(r);
    await waitFor(() => n(f, /^end m2$/) === 1, 10000, "m2 after restart");
    await sleep(500);
    const code2 = await stopAndWait(r);
    check("1 restart", n(f, /^start m1 /) === 1 && n(f, /^start m2 /) === 1 && code2 === 0 && counts(q).ready === 0,
      `m1 started ${n(f, /^start m1 /)}x (no redelivery), m2 handled ${n(f, /^end m2$/)}x, exit ${code2}`);
  }
  // 2 and 3
  for (const idem of [false, true]) {
    const { q, f } = fresh();
    const id = idem ? "m4" : "m3";
    const env = { DRAIN_TEST_AFTER_MS: "6000", SHUTDOWN_DRAIN_TIMEOUT_MS: "1000", ...(idem ? { DRAIN_TEST_IDEMPOTENT: "1" } : {}) };
    const c = startChild(q, f, env);
    await ready(c);
    await pub(id);
    await waitFor(() => n(f, new RegExp(`^end ${id}$`)) === 1, 10000, `${id} effect done`);
    const code = await stopAndWait(c);
    const afterExit = counts(q);
    const r = startChild(q, f, idem ? { DRAIN_TEST_IDEMPOTENT: "1" } : {});
    await ready(r);
    await waitFor(() => n(f, idem ? new RegExp(`^skip ${id}$`) : new RegExp(`^end ${id}$`)) >= (idem ? 1 : 2), 10000, `${id} redelivered`);
    await sleep(300);
    const code2 = await stopAndWait(r);
    const effectsDone = n(f, new RegExp(`^end ${id}$`));
    const redelivered = n(f, new RegExp(`^start ${id} .*redelivered=1`)) + n(f, new RegExp(`^skip ${id}$`));
    if (!idem) {
      check("2 drain timeout, non-idempotent handler", code === 1 && afterExit.ready === 1 && redelivered === 1 && effectsDone === 2 && code2 === 0,
        `exit ${code} (drain timed out with the ack pending); after exit ready ${afterExit.ready}; redelivered ${redelivered}x; side effect ${effectsDone}x (DUPLICATE, expected for a non-idempotent handler)`);
    } else {
      check("3 drain timeout, idempotent handler", code === 1 && afterExit.ready === 1 && redelivered === 1 && effectsDone === 1 && code2 === 0 && counts(q).ready === 0,
        `exit ${code}; after exit ready ${afterExit.ready}; redelivered ${redelivered}x, skipped; side effect ${effectsDone}x`);
    }
  }
  // 4 and 5
  for (const noDrain of [false, true]) {
    const { q, f } = fresh();
    const id = noDrain ? "m6" : "m5";
    const env = { DRAIN_TEST_FAIL_FIRST: "1", DRAIN_TEST_RETRY_DELAY_MS: "5000", ...(noDrain ? { DRAIN_TEST_NO_DRAIN: "1" } : {}) };
    const c = startChild(q, f, env);
    await ready(c);
    await pub(id);
    await waitFor(() => n(f, new RegExp(`^fail ${id}$`)) === 1, 10000, `${id} failed once`);
    await sleep(200);
    const waiting = counts(q);
    const code = await stopAndWait(c);
    await sleep(500);
    const afterExit = counts(q);
    const r = startChild(q, f, { DRAIN_TEST_FAIL_FIRST: "1" });
    await ready(r);
    await sleep(noDrain ? 7000 : 0);
    if (!noDrain) await waitFor(() => n(f, new RegExp(`^end ${id}$`)) === 1, 10000, `${id} retried`);
    const code2 = await stopAndWait(r);
    const handled = n(f, new RegExp(`^end ${id}$`));
    if (!noDrain) {
      // the logger prints the step's fields on the lines after it (pretty) or on the same line (JSON)
      const plain = c.output.replace(/\x1b\[[0-9;]*m/g, "");
      const at = plain.indexOf("step flush-retries");
      const block = at < 0 ? "" : plain.slice(at, plain.indexOf("[Shutdown] step", at + 20) >>> 0);
      const flushed = /published"?\s*[:=]\s*1\b/.test(block);
      check("4 retry pending at the stop, with the drain", flushed && waiting.ready === 0 && waiting.unacked === 0 && code === 0 && afterExit.ready === 1 && handled === 1 && n(f, new RegExp(`^start ${id} attempt=1`)) === 1 && code2 === 0,
        `waiting for retry: ready ${waiting.ready} unacked ${waiting.unacked} (acked, held in the process); exit ${code}; flush-retries published ${flushed ? 1 : "(not found)"}; after exit ready ${afterExit.ready}; handled after restart ${handled}x (attempt 1)`);
    } else {
      check("5 retry pending at the stop, middleware without the drain (the gap)", code === 0 && afterExit.ready === 0 && handled === 0,
        `exit ${code}; after exit ready ${afterExit.ready}; handled after restart ${handled}x: the retry was LOST (in-process timer)`);
    }
  }
  // 6
  {
    const { q, f } = fresh();
    const c = startChild(q, f, { DRAIN_TEST_FAIL_FIRST: "1", DRAIN_TEST_FAIL_AFTER_MS: "1500" });
    await ready(c);
    await pub("m7");
    await waitFor(() => n(f, /^start m7 /) === 1, 10000, "m7 started");
    const code = await stopAndWait(c);
    const afterExit = counts(q);
    const r = startChild(q, f);
    await ready(r);
    await waitFor(() => n(f, /^end m7$/) === 1, 10000, "m7 after restart");
    await sleep(300);
    const code2 = await stopAndWait(r);
    check("6 handler fails while stopping", code === 0 && n(f, /^fail m7$/) === 1 && afterExit.ready === 1 && n(f, /^start m7 .*redelivered=1/) === 1 && n(f, /^end m7$/) === 1 && code2 === 0,
      `failed during the drain: nacked with requeue (exit ${code}, ready ${afterExit.ready}); after restart redelivered and handled ${n(f, /^end m7$/)}x`);
  }
} catch (err) {
  results.push({ scenario: "run", ok: false, detail: err.message });
  say(`FAIL run: ${err.message}`);
} finally {
  try { docker("rm", "-f", name); } catch {}
  say(`broker removed: ${name}`);
}
const ok = results.length > 0 && results.every((r) => r.ok);
say(`verdict: ${ok ? "PASS" : "FAIL"} (${results.filter((r) => r.ok).length}/${results.length})`);
fs.writeFileSync(path.join(out, "run.txt"), `${log.join("\n")}\n`);
process.exit(ok ? 0 : 1);
