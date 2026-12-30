/**
 * Freeze batches before running an earlier account-service image
 * (docs/design/BATCH_POSTING_ROLLBACK_PLAN.md 3.2). Only for an owner-approved rollback, with the service
 * stopped and after the drain (3.1).
 *
 * DRY-RUN BY DEFAULT: prints counts only. --apply needs --expect-db and the image ids, and refuses while any
 * batch is in progress under the old protocol (drain incomplete). Writes a receipt (counts, timestamp, image
 * ids; no member, payment or amount data).
 *
 *   node scripts/batch-rollback-freeze.js [--target-env=dev|uat]
 *   node scripts/batch-rollback-freeze.js --apply --expect-db=<db> --from-image=<sha256:...> --to-image=<sha256:...> [--receipt=<path>]
 */
import fs from "node:fs";
import path from "node:path";
import dotenvFlow from "dotenv-flow";
import mongoose from "mongoose";
import { connectDB, disconnectDB } from "../src/config/db.js";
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
  await connectDB(undefined, { autoIndex: false });
  try {
    const db = assertMigrationTarget(mongoose.connection.name, argv, { apply });
    const result = await rollbackFreeze({ apply });
    const receipt = { kind: "batch-rollback-freeze", database: db, fromImage: arg("from-image") || null, toImage: arg("to-image") || null, ...result };
    console.log(JSON.stringify(receipt, null, 2));
    if (apply) {
      const file = arg("receipt") || path.resolve(`rollback-freeze-receipt-${result.at.replace(/[:.]/g, "-")}.json`);
      fs.writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
      console.log(`[rollback-freeze] receipt written: ${file}`);
    }
    if (result.refused) {
      console.error(`[rollback-freeze] REFUSED: ${result.refused}`);
      process.exitCode = 3;
    }
  } finally {
    await disconnectDB().catch(() => {});
  }
}

main().catch((e) => {
  console.error(`[rollback-freeze] ${e.message}`);
  process.exitCode = 2;
});
