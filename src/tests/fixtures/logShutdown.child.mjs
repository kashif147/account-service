// Child process for logOutputOrdering.test.mjs: the REAL shutdown coordinator (services/shutdown.coordinator.js)
// with no-op dependencies and its default exit (process.exit), after a burst of log lines, so its step lines are
// queued behind pending output when it exits. The parent reads slowly. Every step must arrive, in order.
const { default: logger } = await import("../../config/logger.js");
const { shutdown } = await import("../../services/shutdown.coordinator.js");
const NOISE = Number(process.env.NOISE) || 200;
for (let i = 0; i < NOISE; i++) logger.info({ i, pad: "x".repeat(300) }, `noise ${i}`);
// DEP_DELAY_MS: each dependency takes that long, so earlier step lines are already being written when the last
// ones are logged (the in-flight write that the old exit-time flush skipped).
const delay = Number(process.env.DEP_DELAY_MS) || 0;
const noop = async () => {
  if (delay) await new Promise((r) => setTimeout(r, delay));
};
// BIG_LINE_BYTES: one line larger than the pipe logged just before the shutdown; with the parent not reading yet
// (HOLD in the test), its write is still in flight while the step lines are logged.
const big = Number(process.env.BIG_LINE_BYTES) || 0;
if (big) logger.info({ big: "Z".repeat(big) }, "big line");
await shutdown("SIGTERM", {
  drainTimeoutMs: 1000,
  deps: { stopSchedulers: noop, drainBatch: noop, busy: () => ({ batchWork: false, ddPrepare: false }), stopRelay: noop, closeBroker: noop, closeDatabase: noop },
});
