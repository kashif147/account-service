// Proposal C (owner direction 2026-12-31): at shutdown, stop accepting new broker messages and drain the message
// handlers that are running, so no consumer stops with a message unacknowledged. docs/design/BATCH_MAINTENANCE_LOCK.md
// section 9.
//
// Installed on the middleware's consumer instance (rabbitmq-middleware pinned in package.json); its methods are
// wrapped on the instance only, after checking they exist (installConsumerDrain refuses otherwise, and a test pins
// the shape of the pinned version):
//   - handleMessage: counted while it runs (handler + its ack / nack / retry), so the shutdown drain waits for it.
//     A delivery that arrives after the stop began is returned to the queue untouched (nack, requeue): no
//     handler runs for it.
//   - retryMessage: the middleware acks a failed message and republishes it after retryDelay x attempt (5, 10,
//     15 s) from an in-process timer, so a process stopping inside that delay loses the message. Here the same ack +
//     delayed republish is tracked; at shutdown the pending republishes are published at once (before the broker
//     closes), and a retry that starts after the stop began is returned to the queue instead (nack, requeue).
// stopConsuming() cancels every consumer (basic.cancel: the broker sends nothing more), then the coordinator's
// drain waits for inFlightDeliveries() == 0 and calls flushPendingRetries() before the broker closes. Messages the
// broker had sent but no handler started are unacknowledged and return to the queue when the channel closes.
import logger from "../config/logger.js";

let installed = null;
let stopping = false;
let inFlight = 0;
const pendingRetries = new Set();

const REQUIRED = ["handleMessage", "retryMessage", "cancelAllConsumers"];

export function installConsumerDrain(consumer) {
  if (installed === consumer || consumer?.__consumerDrainOriginals) {
    installed = consumer;
    return true; // never wrapped twice
  }
  const missing = REQUIRED.filter((k) => typeof consumer?.[k] !== "function");
  if (missing.length) {
    logger.error({ alert: "CONSUMER_DRAIN_UNAVAILABLE", missing }, "[ConsumerDrain] the middleware consumer lacks the expected methods; drain not installed");
    return false;
  }
  const originalHandle = consumer.handleMessage;
  Object.defineProperty(consumer, "__consumerDrainOriginals", { value: { handleMessage: originalHandle, retryMessage: consumer.retryMessage }, configurable: true });
  consumer.handleMessage = async function drainCountedHandleMessage(msg, channel, queueName) {
    if (stopping) {
      channel.nack(msg, false, true);
      return undefined;
    }
    inFlight += 1;
    try {
      return await originalHandle.call(this, msg, channel, queueName);
    } finally {
      inFlight -= 1;
    }
  };
  consumer.retryMessage = async function drainTrackedRetryMessage(msg, channel, retryCount) {
    if (stopping) {
      // not acknowledged yet: back to the queue now, redelivered after the restart (retry count unchanged)
      channel.nack(msg, false, true);
      return;
    }
    try {
      channel.ack(msg);
      const delay = (this.retryDelay ?? 5000) * retryCount;
      const entry = {
        publish: () =>
          channel.publish(msg.fields.exchange, msg.fields.routingKey, msg.content, {
            ...msg.properties,
            headers: { ...msg.properties.headers, "x-retry-count": retryCount, "x-original-queue": msg.fields.routingKey },
          }),
      };
      entry.timer = setTimeout(() => {
        pendingRetries.delete(entry);
        entry.publish();
      }, delay);
      pendingRetries.add(entry);
    } catch (error) {
      logger.error({ err: error.message }, "[ConsumerDrain] retry failed");
      channel.nack(msg, false, false);
    }
  };
  installed = consumer;
  return true;
}

export async function stopConsuming() {
  stopping = true;
  if (installed) await installed.cancelAllConsumers();
}

export const inFlightDeliveries = () => inFlight;
export const pendingRetryCount = () => pendingRetries.size;

/** Publish every pending retry now (before the broker closes). Returns how many were published. */
export function flushPendingRetries() {
  let n = 0;
  for (const entry of [...pendingRetries]) {
    clearTimeout(entry.timer);
    pendingRetries.delete(entry);
    try {
      entry.publish();
      n += 1;
    } catch (error) {
      logger.error({ alert: "CONSUMER_RETRY_LOST", err: error.message }, "[ConsumerDrain] a pending retry could not be published");
    }
  }
  return n;
}

/** Tests only. */
export function resetConsumerDrainForTests() {
  const o = installed?.__consumerDrainOriginals;
  if (o) {
    installed.handleMessage = o.handleMessage;
    installed.retryMessage = o.retryMessage;
    delete installed.__consumerDrainOriginals;
  }
  installed = null;
  stopping = false;
  inFlight = 0;
  for (const e of pendingRetries) clearTimeout(e.timer);
  pendingRetries.clear();
}
