// Child process for logOutputOrdering.test.mjs: the REAL shutdown coordinator (services/shutdown.coordinator.js)
// with no-op dependencies and its default exit (process.exit), after a burst of log lines, so its step lines are
// queued behind pending output when it exits. The parent reads slowly. Every step must arrive, in order.
const { default: logger } = await import("../../config/logger.js");
const { shutdown } = await import("../../services/shutdown.coordinator.js");
const NOISE = Number(process.env.NOISE) || 200;
for (let i = 0; i < NOISE; i++) logger.info({ i, pad: "x".repeat(300) }, `noise ${i}`);
const noop = async () => {};
await shutdown("SIGTERM", {
  drainTimeoutMs: 1000,
  deps: { stopSchedulers: noop, drainBatch: noop, busy: () => ({ batchWork: false, ddPrepare: false }), stopRelay: noop, closeBroker: noop, closeDatabase: noop },
});
