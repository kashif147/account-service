#!/usr/bin/env node
/**
 * Batch maintenance procedure (owner 2026-12-30; src/services/batch.maintenance.service.js,
 * docs/design/BATCH_MAINTENANCE_LOCK.md). One step per run, in this order:
 *
 *   status                              read only (default): guard state, acknowledgements, database activity
 *   begin   --lock-id=<id> --reason=..  open -> draining: nothing is created, queued or claimed from now on;
 *                                       a running batch stops at its next payment boundary
 *   lock    --lock-id=<id>              draining -> locked: needs an acknowledgement (running: false) from every
 *                                       instance that acknowledged, at least one, or --service-down-confirmed
 *                                       (the procedure verified the service is stopped); and no activity in the
 *                                       database (progress inside the lease, imports in progress); then stamps
 *                                       every batch
 *   requeue-queued --lock-id=<id> --reason=..
 *                                       (rollback only, proposal A) while locked: every queued batch with no
 *                                       posting traces (findPostedTraces) is returned to pending, audited in
 *                                       maintenanceRequeues[]; a batch with traces or an unreadable check stays
 *                                       queued and is counted (the freeze then refuses). Without --apply: dry run
 *   fence-legacy --lock-id=<id>         (rollback only; A DATABASE CONFIGURATION CHANGE, own approval) while
 *                                       locked: a collection validator on batchdetails refuses, for every image,
 *                                       a new batch, queueing and every claim (src/services/batch.legacyFence.service.js);
 *                                       refused while a batch violates it or another validator exists. Dry run
 *                                       without --apply
 *   unfence-legacy --lock-id=<id>       removes that validator (only this lock's), restoring the options before it
 *   reconcile --lock-id=<id>            (proposal B) read only, then records its counts on the guard (--apply):
 *                                       batch creation / processing / ledger entries / posting states in the lock's
 *                                       window, unstamped batches, traces on requeued batches, integrity of
 *                                       protocol-2 batches (src/services/batch.releaseReconciliation.service.js)
 *   release --lock-id=<id> --reason=..  unstamps every batch, then -> open (a separate, approved step); refused
 *                                       while a fence is installed, and (locked) without a passing reconciliation
 *                                       newer than every other guard change; a failing one only with
 *                                       --findings-reviewed-by=<who> --findings-digest=<its digest>
 *
 * Every step other than status needs --apply and --expect-db=<database name> (assertMigrationTarget). A step whose
 * outcome was lost is run again: each is idempotent for its own lock id. Prints counts and states only (no member
 * data). Connects with a plain connection (autoIndex off, never connectDB): it creates no index; the guard
 * document is created by "begin" (or by the service's first guarded entry), in the batchMaintenanceGuards
 * collection. Exit: 0 done, 2 error, 3 refused (nothing changed), 4 incomplete (requeue-queued: some batches stay queued; reconcile: findings recorded).
 *
 * Receipts (proposal B, owner 2026-12-31): every step run with --apply that is done (0) or incomplete (4) writes a
 * write-once, counts-only receipt (step, outcome, lock id, by, database name, time, the step's counts; never member
 * data) to --receipt=<path>, else to $BATCH_MAINTENANCE_RECEIPT_DIR (default: the current directory) as
 * batch-maintenance-<step>-<lock id>-<time>.json. An existing receipt path is refused before anything changes. A
 * refused step (3) changed nothing and writes none; dry runs and status write none.
 */
import fs from "node:fs";
import path from "node:path";
import dotenvFlow from "dotenv-flow";
import mongoose from "mongoose";
import { assertMigrationTarget } from "./lib/migrationTargetGuard.js";
import { requeueQueuedToPending } from "../src/services/batch.rollbackRequeue.service.js";
import { fenceLegacy, legacyFenceStatus, unfenceLegacy } from "../src/services/batch.legacyFence.service.js";
import { reconcileBeforeRelease } from "../src/services/batch.releaseReconciliation.service.js";
import {
  beginDrain,
  databaseActivity,
  lockAfterDrain,
  readMaintenanceState,
  releaseLock,
} from "../src/services/batch.maintenance.service.js";

dotenvFlow.config({ silent: true });

const argv = process.argv.slice(2);
const arg = (k) => {
  const hit = argv.find((a) => a.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3).trim() : "";
};
const apply = argv.includes("--apply");
const step = argv.find((a) => !a.startsWith("--")) || "status";

async function main() {
  if (!["status", "begin", "lock", "requeue-queued", "fence-legacy", "unfence-legacy", "reconcile", "release"].includes(step)) throw new Error(`unknown step ${step}`);
  const dryRunnable = ["requeue-queued", "fence-legacy", "unfence-legacy", "reconcile"].includes(step);
  if (step !== "status" && !apply && !dryRunnable) throw new Error(`${step} changes state: it needs --apply (and --expect-db)`);
  const lockId = arg("lock-id");
  if (step !== "status" && !/^[A-Za-z0-9._:-]{8,64}$/.test(lockId)) throw new Error("--lock-id=<8-64 of [A-Za-z0-9._:-]> required");
  const receiptFile = apply && step !== "status"
    ? arg("receipt") || path.resolve(process.env.BATCH_MAINTENANCE_RECEIPT_DIR || ".", `batch-maintenance-${step}-${lockId}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
    : null;
  if (receiptFile && fs.existsSync(receiptFile)) throw new Error(`receipt ${receiptFile} already exists; nothing changed`);
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error("MONGODB_URI / MONGO_URI is not set");
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
  try {
    const db = assertMigrationTarget(mongoose.connection.name, argv, { apply });
    const by = arg("by") || "batch-maintenance-script";
    let result;
    if (step === "begin") result = await beginDrain({ lockId, by, reason: arg("reason") || null });
    else if (step === "lock") result = await lockAfterDrain({ lockId, by, serviceDownConfirmed: argv.includes("--service-down-confirmed") });
    else if (step === "release") result = await releaseLock({ lockId, by, reason: arg("reason") || null, findingsReviewedBy: arg("findings-reviewed-by") || null, findingsDigest: arg("findings-digest") || null });
    else if (step === "reconcile") {
      const r = await reconcileBeforeRelease({ lockId, by, apply });
      result = r.refused ? { ok: false, reason: r.refused } : { ...r, ok: true, passed: r.ok };
      if (!r.refused && !r.ok) result.incomplete = `the reconciliation found ${JSON.stringify(r.findings)} (digest ${r.digest}); release needs a finance review of exactly these findings`;
    }
    else if (step === "fence-legacy") result = await fenceLegacy({ lockId, by, apply });
    else if (step === "unfence-legacy") result = await unfenceLegacy({ lockId, by, apply });
    else if (step === "requeue-queued") {
      const r = await requeueQueuedToPending({ lockId, by, reason: arg("reason") || null, apply });
      result = { ...r, ok: r.refused == null, reason: r.refused };
      if (r.refused == null && apply && r.queued !== r.returned) {
        result.incomplete = `${r.queued - r.returned} queued batch(es) not returned (traces ${r.tracesFound}, unreadable ${r.unreadable}, changed ${r.changedMeanwhile}, not stamped ${r.notStamped}): they stay queued and the freeze will refuse; finance reviews them (the batches returned are audited)`;
      }
    }
    const m = await readMaintenanceState();
    const acks = Object.values(m.acks || {}).map((a) => ({ at: a.at, lockId: a.lockId, running: a.running }));
    const out = { database: db, step, result: result || null, state: m.state, lockId: m.lockId, acks, activity: await databaseActivity(), legacyFence: await legacyFenceStatus() };
    console.log(JSON.stringify(out, null, 2));
    if (receiptFile && result && (result.ok === true || result.incomplete)) {
      const receipt = { kind: "batch-maintenance", step, outcome: result.incomplete ? "incomplete" : "done", database: db, lockId, by, at: new Date().toISOString(), result: countsOnly(result), state: m.state };
      fs.writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
      console.log(`[batch-maintenance] receipt written: ${receiptFile}`);
    }
    if (result?.incomplete) {
      console.error(`[batch-maintenance] INCOMPLETE: ${result.incomplete}`);
      process.exitCode = 4;
    } else if (result && result.ok !== true) {
      console.error(`[batch-maintenance] REFUSED: ${result.reason}; nothing changed`);
      process.exitCode = 3;
    }
  } finally {
    await mongoose.disconnect();
  }
}

/** The receipt keeps numbers, booleans, states, codes, ids and digests: no free text from records, no member data. */
function countsOnly(v, depth = 0) {
  if (v == null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return v.length <= 200 ? v : `${v.slice(0, 200)}...`;
  if (v instanceof Date) return v.toISOString();
  if (depth > 3) return "(nested)";
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => countsOnly(x, depth + 1));
  if (typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (!/member|name|email|iban|bic|payer|description/i.test(k)) out[k] = countsOnly(x, depth + 1);
    return out;
  }
  return String(v);
}

main().catch((err) => {
  console.error(`[batch-maintenance] ERROR: ${err.message}`);
  process.exitCode = 2;
});
