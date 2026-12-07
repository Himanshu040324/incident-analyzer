const { buildAlert } = require("./windowCounter");

// Per-message detector logic with all I/O injected (wired in anomalyDetector.js).
//
// A malformed message is skipped, never thrown: one bad record must not crash the
// consumer or block the partition. (The indexer already dead-letters these, so the
// detector only counts and logs them, to avoid filing every bad message twice.)
// Real failures (Redis/Mongo down) do throw, so Kafka redelivers the message;
// that is safe because window entries and alert dedup are both idempotent.
function createDetector({ windowCounter, processAlert, logger }) {
  const stats = { processed: 0, ignored: 0, malformed: 0, alerts: 0 };

  async function handleMessage({ value, partition, offset }) {
    let log;
    try {
      log = JSON.parse(value == null ? "" : value.toString());
    } catch {
      return skip("invalid JSON");
    }
    if (log === null || typeof log !== "object" || typeof log.service !== "string" || typeof log.level !== "string") {
      return skip("missing service/level");
    }

    // Only ERROR and CRITICAL count towards a burst.
    if (log.level !== "ERROR" && log.level !== "CRITICAL") {
      stats.ignored++;
      return;
    }
    if (typeof log.message !== "string") return skip("error log without a message");

    const { entries, exceeded } = await windowCounter.record(log.service, {
      id: `${partition}-${offset}`,
      message: log.message,
      traceId: log.traceId,
      level: log.level,
      timestamp: log.timestamp,
    });
    stats.processed++;

    if (exceeded) {
      stats.alerts++;
      await processAlert(buildAlert(log.service, log, entries));
    }

    function skip(reason) {
      stats.malformed++;
      logger.warn({ partition, offset: String(offset), reason }, "detector skipped a malformed message");
    }
  }

  return { handleMessage, stats };
}

module.exports = { createDetector };
