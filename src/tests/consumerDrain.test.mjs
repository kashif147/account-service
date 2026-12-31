// Proposal C: stop accepting broker messages at shutdown and drain the running handlers (src/rabbitMQ/consumerDrain.js).
// Runs against the real consumer instance of the pinned rabbitmq-middleware, with a recording channel (no broker).
// Run: npm run test:node -- src/tests/consumerDrain.test.mjs
import test, { afterEach } from "node:test";
import assert from "node:assert";
import { consumer } from "@projectShell/rabbitmq-middleware";

const drain = await import("../rabbitMQ/consumerDrain.js");
const coord = await import("../services/shutdown.coordinator.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function recordingChannel() {
  const calls = [];
  return {
    calls,
    ack: (m) => calls.push(["ack", m.id]),
    nack: (m, all, requeue) => calls.push(["nack", m.id, requeue]),
    publish: (ex, rk, content, props) => calls.push(["publish", rk, props.headers["x-retry-count"]]),
  };
}
let seq = 0;
const message = (eventType) => ({
  id: ++seq,
  content: Buffer.from(JSON.stringify({ eventType, eventId: `e${seq}`, data: {} })),
  fields: { routingKey: eventType, exchange: "test.events", redelivered: false },
  properties: { headers: {} },
});

afterEach(() => drain.resetConsumerDrainForTests());

test("the pinned middleware consumer has the methods the drain wraps (fails closed when it does not)", () => {
  for (const k of ["handleMessage", "retryMessage", "cancelAllConsumers"]) assert.equal(typeof consumer[k], "function", k);
  assert.equal(drain.installConsumerDrain({ handleMessage() {} }), false, "refused without the expected methods");
  assert.equal(drain.installConsumerDrain(consumer), true);
  assert.equal(consumer.handleMessage.name, "drainCountedHandleMessage");
});

test("a running handler is counted until its acknowledgement; after the stop a new delivery is returned to the queue untouched", async () => {
  drain.installConsumerDrain(consumer);
  let ran = 0;
  consumer.registerHandler("test.slow.v1", async () => {
    ran += 1;
    await sleep(150);
  });
  const ch = recordingChannel();
  const m1 = message("test.slow.v1");
  const p = consumer.handleMessage(m1, ch, "q");
  await sleep(20);
  assert.equal(drain.inFlightDeliveries(), 1);
  await drain.stopConsuming();
  assert.equal(drain.inFlightDeliveries(), 1, "the stop waits for it, never interrupts it");
  const m2 = message("test.slow.v1");
  await consumer.handleMessage(m2, ch, "q");
  await p;
  assert.equal(drain.inFlightDeliveries(), 0);
  assert.equal(ran, 1, "no handler ran for the delivery after the stop");
  assert.deepEqual(ch.calls, [["nack", m2.id, true], ["ack", m1.id]]);
});

test("a failed message's retry is tracked: published at once when the shutdown flushes (the middleware's timer would be lost on exit); a retry after the stop goes back to the queue unacknowledged", async () => {
  drain.installConsumerDrain(consumer);
  consumer.registerHandler("test.fails.v1", async () => {
    throw new Error("fictional failure");
  });
  const ch = recordingChannel();
  const m1 = message("test.fails.v1");
  await consumer.handleMessage(m1, ch, "q");
  assert.deepEqual(ch.calls, [["ack", m1.id]]);
  assert.equal(drain.pendingRetryCount(), 1);
  assert.equal(drain.flushPendingRetries(), 1);
  assert.equal(drain.pendingRetryCount(), 0);
  assert.deepEqual(ch.calls.at(-1), ["publish", "test.fails.v1", 1]);

  // the stop began while the handler ran: its retry is not acked and republished later, but requeued now
  let release;
  consumer.registerHandler("test.failslow.v1", async () => {
    await new Promise((r) => (release = r));
    throw new Error("fictional failure");
  });
  const m2 = message("test.failslow.v1");
  const p = consumer.handleMessage(m2, ch, "q");
  await sleep(10);
  await drain.stopConsuming();
  release();
  await p;
  assert.deepEqual(ch.calls.at(-1), ["nack", m2.id, true]);
  assert.equal(drain.pendingRetryCount(), 0);
});

test("the coordinator cancels the consumers before the drain, waits for running deliveries and flushes retries before the broker closes", async () => {
  drain.installConsumerDrain(consumer);
  const order = [];
  let deliveries = 1;
  const deps = {
    stopSchedulers: async () => order.push("stop-schedulers"),
    drainBatch: async () => order.push("drain-batch"),
    stopConsuming: async () => order.push("stop-consuming"),
    busy: () => ({ batchWork: false, ddPrepare: false, deliveries }),
    flushRetries: () => (order.push("flush-retries"), 2),
    stopRelay: async () => order.push("stop-relay"),
    closeBroker: async () => order.push("close-broker"),
    closeDatabase: async () => order.push("close-database"),
  };
  coord.resetShutdownForTests();
  setTimeout(() => { order.push("delivery-acked"); deliveries = 0; }, 150);
  const exits = [];
  const res = await coord.shutdown("SIGTERM", { deps, drainTimeoutMs: 3000, exit: (c) => exits.push(c) });
  assert.equal(res.drained, true);
  assert.deepEqual(order, ["stop-schedulers", "drain-batch", "stop-consuming", "delivery-acked", "flush-retries", "stop-relay", "close-broker", "close-database"]);
  assert.deepEqual(exits, [0]);
  coord.resetShutdownForTests();
});
