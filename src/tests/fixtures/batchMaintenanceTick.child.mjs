// Child process for batchMaintenanceLock.test.mjs: a freshly started process (as after a restart) runs one real
// cron tick against the test's throwaway mongod and reports. No broker: publishing is a no-op here.
// Env: CHILD_DB_URL (throwaway loopback mongod only).
import mongoose from "mongoose";

const url = process.env.CHILD_DB_URL;
if (!url || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(url)) {
  console.error("CHILD_DB_URL must be a loopback throwaway mongod");
  process.exit(3);
}
await mongoose.connect(url, { autoIndex: false, autoCreate: false });
const { publisher } = await import("../../rabbitMQ/index.js");
publisher.publish = async () => ({ success: true, eventId: "test" });
const { tick } = await import("../../services/batch.processing.cron.service.js");
const { readMaintenanceState } = await import("../../services/batch.maintenance.service.js");
await tick();
const m = await readMaintenanceState();
process.stdout.write(`${JSON.stringify({ ticked: true, state: m.state })}\n`);
await mongoose.disconnect();
process.exit(0);
