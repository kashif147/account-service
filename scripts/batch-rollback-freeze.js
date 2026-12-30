/**
 * Freeze batches before running an earlier account-service image
 * (docs/design/BATCH_POSTING_ROLLBACK_PLAN.md 3.2). Only for an owner-approved rollback, with the service
 * stopped and after the drain (3.1).
 *
 * DRY-RUN BY DEFAULT: prints counts only. --apply needs --expect-db and the image ids, and refuses while any
 * batch is in progress under the old protocol (drain incomplete). Writes a receipt (counts, timestamp, image
 * ids; no member, payment or amount data) only for a complete freeze.
 * It connects with a plain connection (autoIndex off, never connectDB): it creates no index or collection
 * (owner D-IDX rule, 2026-12-30). Exit codes: 0 done (or dry run), 2 error, 3 refused (nothing changed),
 * 4 incomplete (a batch changed between the read and its update: stop, re-run the dry run, report).
 *
 *   node scripts/batch-rollback-freeze.js [--target-env=dev|uat]
 *   node scripts/batch-rollback-freeze.js --apply --expect-db=<db> --from-image=<sha256:...> --to-image=<sha256:...> [--receipt=<path>]
 */
import fs from "node:fs";
import path from "node:path";
import dotenvFlow from "dotenv-flow";
import mongoose from "mongoose";
import { assertMigrationTarget } from "./lib/migrationTargetGuard.js";
import { rollbackFreeze } from "../src/services/batch.rollbackFreeze.service.js";

dotenvFlow.config({ silent: true });

const argv = process.argv.slice(2);
const arg = (k) => {
  const hit = argv.find((a) => a.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3).trim() : "";
};
const apply = argv.includes("--apply");

async function main() {
  if (apply && (!arg("from-image") || !arg("to-image"))) {
    throw new Error("--apply requires --from-image=<id> (the image being replaced) and --to-image=<id> (the earlier image)");
  }
  const receiptFile = apply ? arg("receipt") || path.resolve(`rollback-freeze-receipt-${new Date().toISOString().replace(/[:.]/g, "-")}.json`) : null;
  if (receiptFile && fs.existsSync(receiptFile)) throw new Error(`receipt ${receiptFile} already exists; nothing changed`);
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error("MONGODB_URI / MONGO_URI is not set");
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
  try {
    const db = assertMigrationTarget(mongoose.connection.name, argv, { apply });
    const result = await rollbackFreeze({ apply });
    const receipt = { kind: "batch-rollback-freeze", database: db, fromImage: arg("from-image") || null, toImage: arg("to-image") || null, ...result };
    console.log(JSON.stringify(receipt, null, 2));
    if (result.refused) {
      console.error(`[rollback-freeze] REFUSED: ${result.refused}; no receipt written`);
      process.exitCode = 3;
      return;
    }
    const changed = result.validationFailed.changedMeanwhile + result.protocol2InProgress.changedMeanwhile;
    if (apply && changed > 0) {
      console.error(`[rollback-freeze] INCOMPLETE: ${changed} batch(es) changed between the read and the update; no receipt written. Stop and report.`);
      process.exitCode = 4;
      return;
    }
    if (apply) {
      fs.writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
      console.log(`[rollback-freeze] receipt written: ${receiptFile}`);
    }
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}

main().catch((e) => {
  console.error(`[rollback-freeze] ${e.message}`);
  process.exitCode = 2;
});
