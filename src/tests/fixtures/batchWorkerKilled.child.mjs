// Child process for batchCreateDuplicate.test.mjs (interrupted-processing containment, 2026-12-29).
// It runs the real cron tick (claim + worker) against the test's throwaway mongod and kills itself with
// SIGKILL at one point, as a service restart would: no catch block, no finally, nothing written after.
//   KILL_AT=before-posting   the batch is claimed; killed just before the first payment is posted
//   KILL_AT=after-ledger-write  killed right after the first payment's ledger entry is written (before
//                            its balance roll-up, its event and the next payment)
//   KILL_AT=during-posting   the first payment is posted; the second is recorded, killed as it is posted
//   KILL_AT=after-posting    every payment is posted and recorded; killed before completion is written
// Env: CHILD_DB_URL (throwaway mongod only). No broker: publishing is a no-op here.
import mongoose from "mongoose";

const url = process.env.CHILD_DB_URL;
if (!url || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(url)) {
  console.error("CHILD_DB_URL must be a loopback throwaway mongod");
  process.exit(3);
}
await mongoose.connect(url);
const { publisher } = await import("../../rabbitMQ/index.js");
// the suite preload's stub (scripts/test/node-test-setup.mjs): no broker, publishing succeeds
publisher.publish = async () => ({ success: true, eventId: "test" });
const { default: BatchDetail } = await import("../../models/batch.detail.model.js");
const { default: GL } = await import("../../models/glTransaction.model.js");

const KILL_AT = process.env.KILL_AT;
const die = () => process.kill(process.pid, "SIGKILL");
const realUpdateOne = BatchDetail.updateOne.bind(BatchDetail);
BatchDetail.updateOne = function (filter, update, ...rest) {
  const set = update?.$set || {};
  if (KILL_AT === "before-posting" && set.postingStartedAt) die();
  if (KILL_AT === "after-posting" && set.batchStatus === "processed") die();
  return realUpdateOne(filter, update, ...rest);
};
if (KILL_AT === "during-posting" || KILL_AT === "after-ledger-write") {
  const realCreate = GL.create.bind(GL);
  // n = how many distinct payments (docNos) have reached their GL write. Not calls: the ledger write runs
  // in a transaction that withTransaction may re-run after a transient error, calling create again for
  // the same payment.
  const seen = new Set();
  let n = 0;
  GL.create = async (...args) => {
    const doc = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (!seen.has(doc?.docNo)) {
      seen.add(doc?.docNo);
      n = seen.size;
    }
    if (KILL_AT === "during-posting" && n === 2) die();
    const out = await realCreate(...args);
    if (KILL_AT === "after-ledger-write" && n === 1) die();
    return out;
  };
}

const { tick } = await import("../../services/batch.processing.cron.service.js");
await tick();
// diagnostics for an unexpected end: the gate's state and the batches the tick could see
const { ledgerIntegrityState } = await import("../../services/ledgerIntegrityGate.service.js");
const seen = await BatchDetail.collection.find({}, { projection: { batchStatus: 1, referenceNumber: 1, processingFailedAt: 1 } }).toArray();
console.error("tick ended without being killed", JSON.stringify({ gate: ledgerIntegrityState(), batches: seen.map((b) => [b.referenceNumber, b.batchStatus, Boolean(b.processingFailedAt)]) }));
process.exit(4);
