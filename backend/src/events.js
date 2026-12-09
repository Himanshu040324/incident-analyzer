// Cross-process event bus over Redis pub/sub.
//
// The indexer and detector run as separate processes from the API, so they can
// no longer call socket.io directly. They publish events here; the API process
// subscribes and forwards them to dashboards. Pub/sub is fire-and-forget: if the
// API is down, live events are lost, but the data itself is safe in ES/Mongo.

const CHANNEL = "incident-analyzer:events";

const EVENTS = Object.freeze({
  NEW_LOG: "new-log",
  NEW_INCIDENT: "new-incident",
});

// Used by worker processes. Never throws: a broken event bus must not stop ingestion.
function createEventPublisher({ redis, logger }) {
  return async function publish(type, payload) {
    try {
      await redis.publish(CHANNEL, JSON.stringify({ type, payload }));
    } catch (err) {
      logger.debug({ err: err.message, type }, "event publish failed");
    }
  };
}

// Used by the API process. Logs are batched (one `new-logs` emit per flush
// interval) so a busy pipeline can't flood every browser with one message per
// log; incidents are rare and urgent, so they go out immediately.
function createEventRelay({ subscriber, emit, logger, flushMs = 250, maxBatch = 500 }) {
  let buffer = [];
  let dropped = 0;
  let timer = null;

  function flush() {
    if (buffer.length === 0) return;
    const batch = buffer;
    buffer = [];
    emit("new-logs", batch);
    if (dropped > 0) {
      logger.warn({ dropped }, "log batch overflow: oldest logs dropped from the live feed");
      dropped = 0;
    }
  }

  function onMessage(channel, raw) {
    if (channel !== CHANNEL) return;

    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      logger.warn("ignoring malformed event");
      return;
    }
    if (!event || typeof event.type !== "string") return;

    switch (event.type) {
      case EVENTS.NEW_LOG:
        buffer.push(event.payload);
        if (buffer.length > maxBatch) {
          buffer.shift();
          dropped++;
        }
        break;
      case EVENTS.NEW_INCIDENT:
        emit("new-incident", event.payload);
        break;
      default:
        logger.debug({ type: event.type }, "ignoring unknown event type");
    }
  }

  return {
    async start() {
      subscriber.on("message", onMessage);
      await subscriber.subscribe(CHANNEL);
      timer = setInterval(flush, flushMs);
    },
    async stop() {
      clearInterval(timer);
      timer = null;
      flush();
      subscriber.off("message", onMessage);
      await subscriber.unsubscribe(CHANNEL);
    },
  };
}

module.exports = { CHANNEL, EVENTS, createEventPublisher, createEventRelay };
