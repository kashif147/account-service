// Single shutdown coordinator (owner 2026-12-30). Replaces the four SIGTERM/SIGINT handlers that src/app.js
// registered (two of them twice) and the one in bin/account-service.js, which raced each other: the bin handler
// closed the broker and the database and called process.exit(0) without waiting for the batch drain.
//
// One sequence, run once whatever triggers it (SIGTERM, SIGINT, a fatal error):
//   1. stop-accepting  the HTTP server stops accepting connections (idle keep-alive connections are closed)
//   2. stop-schedulers the batch cron, direct-debit prepare cron and authorisation-expiry cron stop; the running
//                      batch is asked to stop at its next payment boundary (no transaction left open; it gets a
//                      guarded retry after the restart) and the consumer path claims nothing new
//   2b. stop-consuming every broker consumer is cancelled (basic.cancel): no new message is accepted; a delivery
//                      that arrives anyway is returned to the queue untouched (src/rabbitMQ/consumerDrain.js)
//   3. drain           waits until no batch run, no batch write request, no direct-debit prepare tick, no message
//                      handler and no HTTP request of this process is running, at most SHUTDOWN_DRAIN_TIMEOUT_MS (default 5 s).
//                      Budget (scripts/test/shutdown-image-isolated.sh): with an image built from the repository's
//                      Dockerfile, `docker stop` took 0 s with npm as PID 1; a simulation image (unpinned base) took
//                      about 4 s. Either way the 5 s default fits Docker's 10 s grace period; steps 4-6 take < 0.1 s
//   3b. flush-retries  retries of failed messages waiting for their delay are published now (the middleware would
//                      lose them on exit)
//   4. stop-relay      the outbox relay stops (an event not yet published stays pending in the outbox)
//   5. close-broker    the event system and the direct amqplib connection close
//   6. close-database  the database connection closes
// then the process exits: 0 when the drain completed, 1 when it timed out. A process killed before the end
// (SIGKILL after the grace period) leaves at most one open payment transaction, which the server aborts; the
// batch is then recovered by the lease (guarded retry), never posted twice.
import logger from "../config/logger.js";

const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
let running = null;
let httpServer = null;

export function registerHttpServer(server) {
  httpServer = server;
}
export const isShuttingDown = () => running !== null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());

/**
 * deps (injected for tests; defaults are the service's own modules):
 *   drainBatch()        stops the batch cron and requests the boundary stop (drainBatchProcessing)
 *   stopSchedulers()    stops the other schedulers
 *   stopConsuming()     cancels the broker consumers
 *   busy()              { batchWork, ddPrepare, deliveries } of this process
 *   flushRetries()      publishes pending message retries now; returns how many
 *   stopRelay(), closeBroker(), closeDatabase()
 */
export function shutdown(signal, { drainTimeoutMs, deps, exit = (code) => process.exit(code) } = {}) {
  if (running) return running;
  running = (async () => {
    const timeoutMs = Number(drainTimeoutMs ?? process.env.SHUTDOWN_DRAIN_TIMEOUT_MS) || DEFAULT_DRAIN_TIMEOUT_MS;
    const d = deps || (await defaultDeps());
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const step = (name, extra = {}) => logger.info({ signal, step: name, ms: Date.now() - startedAt, ...extra }, `[Shutdown] step ${name}`);
    const result = { signal, drained: false, timedOut: false };
    try {
      step("stop-accepting");
      let serverClosed = !httpServer;
      if (httpServer) {
        httpServer.close(() => {
          serverClosed = true;
        });
        httpServer.closeIdleConnections?.();
      }

      step("stop-schedulers");
      await d.stopSchedulers();
      await d.drainBatch({ timeoutMs: 0 });
      step("stop-consuming");
      await d.stopConsuming();

      step("drain");
      for (;;) {
        const b = d.busy();
        if (!b.batchWork && !b.ddPrepare && !b.deliveries && serverClosed) {
          result.drained = true;
          break;
        }
        if (Date.now() >= deadline) {
          result.timedOut = true;
          logger.error({ signal, alert: "SHUTDOWN_DRAIN_TIMEOUT", ...b, serverClosed, timeoutMs }, "[Shutdown] drain timed out");
          httpServer?.closeAllConnections?.();
          break;
        }
        httpServer?.closeIdleConnections?.();
        await sleep(50);
      }
      step("drained", { drained: result.drained });
      step("flush-retries", { published: d.flushRetries() });

      step("stop-relay");
      await d.stopRelay();
      step("close-broker");
      await d.closeBroker();
      step("close-database");
      await d.closeDatabase();
      step("exit", { code: result.drained ? 0 : 1 });
    } catch (err) {
      logger.error({ signal, err: err.message }, "[Shutdown] error");
      result.error = err.message;
    }
    exit(result.drained && !result.error ? 0 : 1);
    return result;
  })();
  return running;
}

async function defaultDeps() {
  const [cron, job, maint, dd, outbox, authExp, rabbitIndex, rabbitCfg, db, drain] = await Promise.all([
    import("./batch.processing.cron.service.js"),
    import("./batch.process.job.service.js"),
    import("./batch.maintenance.service.js"),
    import("./directDebitPrepare.cron.service.js"),
    import("./outbox.service.js"),
    import("./authorisationExpiry.cron.service.js"),
    import("../rabbitMQ/index.js"),
    import("../config/rabbit.js"),
    import("../config/db.js"),
    import("../rabbitMQ/consumerDrain.js"),
  ]);
  return {
    stopSchedulers: async () => {
      dd.stopDirectDebitPrepareCron();
      authExp.stopAuthorisationExpiryCron();
      job.requestBatchShutdown();
    },
    drainBatch: () => cron.drainBatchProcessing({ timeoutMs: 0 }),
    stopConsuming: async () => {
      try {
        await drain.stopConsuming();
      } catch (err) {
        logger.error({ err: err.message }, "[Shutdown] consumer cancel failed"); // deliveries are still refused (nack, requeue)
      }
    },
    busy: () => ({ batchWork: maint.batchWorkRunning(), ddPrepare: dd.isDirectDebitPrepareRunning(), deliveries: drain.inFlightDeliveries() }),
    flushRetries: () => drain.flushPendingRetries(),
    stopRelay: async () => outbox.stopOutboxRelay(),
    closeBroker: async () => {
      await Promise.allSettled([rabbitIndex.shutdownEventSystem(), rabbitCfg.closeRabbit()]);
    },
    closeDatabase: () => db.disconnectDB(),
  };
}

/** Tests only. */
export function resetShutdownForTests() {
  running = null;
  httpServer = null;
}
