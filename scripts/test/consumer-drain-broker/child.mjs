// Child of scripts/test/consumer-drain-broker.mjs: a consumer process like the service's, against a THROWAWAY
// broker only. The real rabbitmq-middleware consumer, this service's consumer drain (src/rabbitMQ/consumerDrain.js)
// and the real shutdown coordinator (src/services/shutdown.coordinator.js) with only the broker-related
// dependencies (no database, no batch cron, no HTTP server). The handler is fictional: it records its side effects
// as lines in a file (start / end per message), so the driver can count what ran, what finished and what ran twice.
//
// Environment (set by the driver): RABBIT_URL (loopback, throwaway), DRAIN_TEST_QUEUE, DRAIN_TEST_EFFECTS (file),
// DRAIN_TEST_HANDLER_MS, DRAIN_TEST_FAIL_FIRST ("1": a message's first attempt throws), DRAIN_TEST_IDEMPOTENT ("1":
// the handler skips a message whose end is already recorded, as the batch trigger's claim compare-and-set does),
// DRAIN_TEST_NO_DRAIN ("1": the middleware as it is, without the drain), DRAIN_TEST_AFTER_MS (the handler returns,
// so the message is acknowledged, this long AFTER its side effect: effect done, ack pending), DRAIN_TEST_FAIL_AFTER_MS
// (a first attempt throws after this long), DRAIN_TEST_RETRY_DELAY_MS, SHUTDOWN_DRAIN_TIMEOUT_MS.
import fs from "node:fs";
import { init, consumer, shutdown as middlewareShutdown } from "@projectShell/rabbitmq-middleware";
import { installConsumerDrain, stopConsuming, inFlightDeliveries, flushPendingRetries } from "../../../src/rabbitMQ/consumerDrain.js";
import { shutdown } from "../../../src/services/shutdown.coordinator.js";

const url = process.env.RABBIT_URL;
if (!/^amqps?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\]):\d+\/?$/.test(url || "")) {
  console.error("[drain-child] RABBIT_URL must be a loopback throwaway broker");
  process.exit(2);
}
const queue = process.env.DRAIN_TEST_QUEUE;
const effects = process.env.DRAIN_TEST_EFFECTS;
const handlerMs = Number(process.env.DRAIN_TEST_HANDLER_MS || 0);
const afterMs = Number(process.env.DRAIN_TEST_AFTER_MS || 0);
const failAfterMs = Number(process.env.DRAIN_TEST_FAIL_AFTER_MS || 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failFirst = process.env.DRAIN_TEST_FAIL_FIRST === "1";
const idempotent = process.env.DRAIN_TEST_IDEMPOTENT === "1";
const noDrain = process.env.DRAIN_TEST_NO_DRAIN === "1";
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const record = (line) => fs.appendFileSync(effects, `${line}\n`);
const ended = (id) => fs.existsSync(effects) && fs.readFileSync(effects, "utf8").split("\n").includes(`end ${id}`);

await init({ url, logger: quiet, exchanges: [{ name: "drain.test", type: "topic", options: { durable: false } }], maxReconnectAttempts: 0 });
if (!noDrain && !installConsumerDrain(consumer)) process.exit(3);
consumer.retryDelay = Number(process.env.DRAIN_TEST_RETRY_DELAY_MS || 5000);
await consumer.createQueue(queue, { durable: true });
await consumer.bindQueue(queue, "drain.test", ["drain.test.#"]);
consumer.registerHandler("drain.test.v1", async (payload, ctx) => {
  const id = payload.eventId;
  const attempt = Number(ctx.headers?.["x-retry-count"] || 0);
  if (idempotent && ended(id)) {
    record(`skip ${id}`);
    return;
  }
  record(`start ${id} attempt=${attempt} redelivered=${ctx.redelivered ? 1 : 0}`);
  if (failFirst && attempt === 0) {
    await sleep(failAfterMs);
    record(`fail ${id}`);
    throw new Error("fictional first-attempt failure");
  }
  await sleep(handlerMs);
  record(`end ${id}`);
  await sleep(afterMs);
});
await consumer.consume(queue, { prefetch: 5 });

const deps = {
  stopSchedulers: async () => {},
  drainBatch: async () => {},
  stopConsuming: async () => (noDrain ? consumer.cancelAllConsumers() : stopConsuming()),
  busy: () => ({ batchWork: false, ddPrepare: false, deliveries: noDrain ? 0 : inFlightDeliveries() }),
  flushRetries: () => (noDrain ? 0 : flushPendingRetries()),
  stopRelay: async () => {},
  closeBroker: async () => middlewareShutdown(),
  closeDatabase: async () => {},
};
const onSignal = (signal) => {
  console.log(`[drain-child] ${signal}`);
  shutdown(signal, { deps, exit: (code) => { console.log(`[drain-child] exit ${code}`); process.exit(code); } });
};
process.on("SIGTERM", () => onSignal("SIGTERM"));
console.log("[drain-child] ready");
