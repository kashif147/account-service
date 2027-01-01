import pino from "pino";
import { prettyFactory } from "pino-pretty";

// Log output (2027-01-01, the intermittent failures found while testing #79):
// - Outside production each line is formatted synchronously (pino-pretty's formatter, same output) and written
//   to process.stdout, the one ordered stream that the winston console transport (logging-lib) and node:test's
//   child protocol also use. pino-pretty's own stream wrote to fd 1 directly (a SonicBoom): a line could land
//   inside a half-written node:test frame when the pipe was full (pipes are asynchronous on macOS), and the
//   parent then lost that test's result ("ran but not reported"); its transform stream also held lines back
//   under backpressure, beyond any flush.
// - flushLogs() writes out every pending line, in order, before the process ends (bounded: see drainSonicBoom). SonicBoom's exit-time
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
 * Production destination (pino's default, a SonicBoom 4.x on fd 1, asynchronous, minLength 0): every line is
 * written asynchronously as soon as the previous write ends, so waiting until nothing is in flight and nothing is
 * buffered (SonicBoom's own _writing and _len) writes everything, in order. No synchronous write is used: SonicBoom's
 * flushSync() skips a chunk whose write is in flight (reordering) and, on a pipe nobody reads, retries EAGAIN
 * forever inside one synchronous call (every 100 ms), which no timer can interrupt. Bounded (owner 2027-01-02): if
 * lines are still pending at the deadline they are given up, and pino's own exit handler (which calls flushSync
 * again at process exit) is disarmed for this stream, the same way pino disarms it when the stream closes; so a
 * stuck log reader costs at most timeoutMs and a few lines, never the shutdown.
 */
async function drainSonicBoom(dest, deadline) {
  if (!dest || typeof dest.flushSync !== "function" || !("_writing" in dest) || !("_len" in dest)) return;
  while ((dest._writing || dest._len > 0) && Date.now() < deadline) await pause(2);
}

/** Called synchronously right before the process may exit: a stream still holding lines can no longer block it. */
function disarmExitFlushIfPending(dest) {
  if (!dest || typeof dest.flushSync !== "function" || !("_writing" in dest) || !("_len" in dest)) return;
  if (dest._writing || dest._len > 0) dest.flushSync = () => {};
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
  // whichever finished first (the callers exit right after this resolves)
  disarmExitFlushIfPending(logger[pino.symbols.streamSym]);
}

export default logger;
