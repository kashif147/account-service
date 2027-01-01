// Child process for batchMaintenanceLock.test.mjs (single shutdown coordinator): the REAL service entry point
// (bin/account-service.js: HTTP server, crons, event system, the coordinator's signal handlers), started against
// the test's throwaway mongod and receiving a real SIGTERM from the test. The only changes: publishing is a no-op
// (no broker: RABBIT_URL / RABBITMQ_URL unset) and, with SLOW_POST_MS, every ledger write waits
// that long, so the signal arrives while a batch is being posted.
// Env: CHILD_DB_URL (throwaway loopback mongod only), SLOW_POST_MS. Started with cwd = an empty temp directory, so
// dotenv-flow loads no environment file.
const url = process.env.CHILD_DB_URL;
if (!url || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(url)) {
  console.error("CHILD_DB_URL must be a loopback throwaway mongod");
  process.exit(3);
}
// no broker: unset (the service starts without messaging) or a loopback URL only
for (const k of ["RABBIT_URL", "RABBITMQ_URL"]) {
  if (process.env[k] && !/^amqps?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(process.env[k])) {
    console.error(`${k} must be unset or a loopback URL`);
    process.exit(3);
  }
}
process.env.MONGODB_URI = url;
process.env.MONGO_URI = url;
const { publisher } = await import("../../rabbitMQ/index.js");
publisher.publish = async () => ({ success: true, eventId: "test" });
const slow = Number(process.env.SLOW_POST_MS) || 0;
if (slow) {
  const { default: GL } = await import("../../models/glTransaction.model.js");
  const realCreate = GL.create.bind(GL);
  GL.create = async (...args) => {
    await new Promise((r) => setTimeout(r, slow));
    return realCreate(...args);
  };
}
await import("../../../bin/account-service.js");
