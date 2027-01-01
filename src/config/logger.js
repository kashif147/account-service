import pino from "pino";
import { prettyFactory } from "pino-pretty";

// Log output (2027-01-01, the intermittent failures found while testing #79):
// - Outside production each line is formatted synchronously (pino-pretty's formatter, same output) and written
//   to process.stdout, the one ordered stream that the winston console transport (logging-lib) and node:test's
//   child protocol also use. pino-pretty's own stream wrote to fd 1 directly (a SonicBoom): a line could land
//   inside a half-written node:test frame when the pipe was full (pipes are asynchronous on macOS), and the
//   parent then lost that test's result ("ran but not reported"); its transform stream also held lines back
//   under backpressure, beyond any flush.
// - flushLogs() writes out every pending line, in order, before the process ends. SonicBoom's exit-time
//   flushSync skips a chunk whose asynchronous write is still in flight and writes the later chunks first, so
//   the last shutdown lines could come out of order ("exit" before "stop-relay") or not at all; production
//   (the default pino destination, a SonicBoom on fd 1) is affected too.
function prettyStdout() {
  const prettify = prettyFactory({ colorize: true, translateTime: "SYS:standard", ignore: "pid,hostname" });
  return { write: (line) => process.stdout.write(prettify(line)) };
}

const stream = process.env.NODE_ENV === "production" ? undefined : prettyStdout();

const logger = pino({}, stream);

const settle = (fn) =>
  new Promise((resolve) => {
    try {
      fn(() => resolve());
    } catch {
      resolve();
    }
  });

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Production destination (pino's default, a SonicBoom 4.x on fd 1, asynchronous): its flush(cb) calls back at
 * once (minLength 0) and its flushSync() skips a chunk whose write is in flight, so neither alone keeps the
 * order. Wait until no write is in flight (SonicBoom's own _writing flag), then write the rest synchronously.
 */
async function drainSonicBoom(dest, deadline) {
  if (!dest || typeof dest.flushSync !== "function" || !("_writing" in dest)) return;
  while (dest._writing && Date.now() < deadline) await pause(2);
  if (!dest._writing) {
    try {
      dest.flushSync();
    } catch {
      // nothing more can be done at exit
    }
  }
}

/**
 * Resolves once every log line written so far has left the process, in order (pino's destination, then stdout
 * and stderr), or after timeoutMs whatever happens, so an exit path never hangs on it. Never throws.
 */
export async function flushLogs({ timeoutMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let timer;
  const cap = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  const work = (async () => {
    await drainSonicBoom(logger[pino.symbols.streamSym], deadline);
    await Promise.all([process.stdout, process.stderr].map((s) => settle((cb) => s.write("", cb))));
  })();
  await Promise.race([work, cap]);
  clearTimeout(timer);
}

export default logger;
