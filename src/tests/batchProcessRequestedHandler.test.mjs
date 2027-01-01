// D4 (P2, 2026-12-31): the batch.process.requested.v1 consumer published its own batch.process.completed.v1 after
// every run, without `status`, which notification-service shows as "Batch processing completed": a duplicate for a
// processed batch (the job already published it) and a false "completed" for a run handed to guarded recovery,
// refused, or finding the batch already processed. Now the consumer publishes nothing; the job's events remain.
// Fake job results, no database, no broker (the publisher is replaced by a recorder). Fictional data only.
import test, { after, before } from "node:test";
import assert from "node:assert";

const { publisher } = await import("../rabbitMQ/index.js");
const { handleBatchProcessRequested } = await import("../handlers/batchProcessRequested.handler.js");

const TENANT = "cccccccccccccccccccccccc";
const published = [];
let realPublish;
before(() => {
  realPublish = publisher.publish;
  publisher.publish = async (eventType, data, opts) => {
    published.push({ eventType, data, opts });
    return true;
  };
});
after(() => {
  publisher.publish = realPublish;
});

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const msg = (data = {}) => ({ tenantId: TENANT, eventId: "msg-fictional", data: { batchDetailId: "b-fictional-1", userId: "u-fictional", tenantId: TENANT, ...data } });

const cases = [
  ["processed (the job published its own completion)", { success: true, processed: 3, failed: 0 }, "finished"],
  ["already processed (a redelivery)", { success: true, message: "Batch was already processed", processed: 0, failed: 0 }, "finished"],
  ["interrupted, guarded recovery scheduled", { success: false, interrupted: true, recoveryScheduled: true, recoveryAttempt: 1, message: "shutdown", processed: 1, failed: 0 }, "recovery"],
  ["interrupted by maintenance (deferral)", { success: false, interrupted: true, maintenanceDeferred: true, code: "BATCH_MAINTENANCE", processed: 1, failed: 0 }, "deferred"],
  ["not ready for processing", { success: false, message: "Batch is not ready for processing (status: pending)", processed: 0, failed: 0 }, "not_completed"],
  ["tenant mismatch", { success: false, message: "Batch tenant does not match the requested tenant" }, "not_completed"],
  ["not found", { success: false, message: "Batch detail not found" }, "not_completed"],
  ["frozen by the job (it published status failed itself)", { success: false, code: "BATCH_INTEGRITY_FAILURE", message: "x", processed: 0, failed: 0 }, "not_completed"],
  ["ledger integrity unconfirmed", { success: false, code: "LEDGER_INTEGRITY_UNCONFIRMED", processed: 0, failed: 0 }, "deferred"],
  ["shutdown deferred", { success: false, code: "BATCH_SHUTDOWN_DEFERRED", processed: 0, failed: 0 }, "deferred"],
];

for (const [name, result, outcome] of cases) {
  test(`consumer publishes no completion of its own: ${name}`, async () => {
    published.length = 0;
    const calls = [];
    const out = await handleBatchProcessRequested(msg(), { run: async (...a) => (calls.push(a), result), log: silent });
    assert.equal(calls.length, 1, "the job ran once");
    assert.deepEqual(calls[0].slice(0, 2), ["b-fictional-1", TENANT]);
    assert.equal(out.outcome, outcome);
    assert.deepEqual(published, [], "nothing published by the consumer");
  });
}

test("missing batchDetailId: nothing run, nothing published", async () => {
  published.length = 0;
  let ran = false;
  const out = await handleBatchProcessRequested({ tenantId: TENANT, data: { tenantId: TENANT } }, { run: async () => { ran = true; }, log: silent });
  assert.equal(out.outcome, "invalid");
  assert.equal(ran, false);
  assert.deepEqual(published, []);
});

test("envelope / data tenant mismatch is still refused (throws, quarantined by the consumer), nothing run", async () => {
  let ran = false;
  await assert.rejects(
    handleBatchProcessRequested({ tenantId: TENANT, data: { batchDetailId: "b1", tenantId: "dddddddddddddddddddddddd" } }, { run: async () => { ran = true; }, log: silent }),
  );
  assert.equal(ran, false);
});

test("the live consumer registration uses this handler (no inline completion publish left)", async () => {
  const fs = await import("fs");
  const src = fs.readFileSync(new URL("../rabbitMQ/index.js", import.meta.url), "utf8");
  const start = src.indexOf("BATCH_PROCESS_EVENTS.BATCH_PROCESS_REQUESTED, async");
  assert.ok(start > 0, "handler registration found");
  const block = src.slice(start, src.indexOf("consumer.consume(BATCH_PROCESS_QUEUE", start));
  assert.match(block, /handleBatchProcessRequested\(payload/);
  assert.doesNotMatch(block, /BATCH_PROCESS_COMPLETED/);
});
