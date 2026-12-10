const { buildAlert } = require("./windowCounter");

// Per-message detector logic with all I/O injected (wired in anomalyDetector.js).
//
// Modes (config.detector.mode):
//   rule    the threshold rule decides (the original behaviour; the ML service is never called)
//   shadow  the rule decides; the model is scored on every error and the two decisions are
//           compared and counted, nothing else changes
//   ml      the model decides; if it cannot answer (down, slow, bad reply) the rule decides
//
// A malformed message is skipped, never thrown: one bad record must not crash the
// consumer or block the partition. (The indexer already dead-letters these, so the
// detector only counts and logs them, to avoid filing every bad message twice.)
//
// Time: the window runs on each log's own timestamp (see windowCounter.js). An error that would
// fire but is older than maxAlertAgeMs at processing time is not paged in any mode: catching up
// on a backlog must not page for an outage that is already over. One still going pages as soon
// as the detector reaches its current logs.
//
// Real failures (Redis/Mongo down) do throw, so Kafka redelivers the message;
// that is safe because window entries and alert dedup are both idempotent.
function createDetector({
  windowCounter,
  processAlert,
  logger,
  mode = "rule",
  mlClient = null,
  recordDecision = async () => {},
  maxAlertAgeMs = Infinity,
  now = Date.now,
}) {
  if (mode !== "rule" && !mlClient) throw new Error(`detector mode "${mode}" needs an ML client`);
  const stats = { processed: 0, ignored: 0, malformed: 0, alerts: 0, mlFallbacks: 0, late: 0, stale: 0, noTimestamp: 0 };
  const staleLogged = new Set(); // services whose stale skip was logged since their last page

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

    // Only ERROR and CRITICAL count towards a burst. (The model still needs the other levels
    // as context, so in shadow/ml mode they are handed to the client.)
    if (log.level !== "ERROR" && log.level !== "CRITICAL") {
      stats.ignored++;
      if (mode !== "rule" && typeof log.timestamp === "string") mlClient.observe(log);
      return;
    }
    if (typeof log.message !== "string") return skip("error log without a message");

    const { entries, exceeded, late, time, timeSource } = await windowCounter.record(log.service, {
      id: `${partition}-${offset}`,
      message: log.message,
      traceId: log.traceId,
      level: log.level,
      timestamp: log.timestamp,
    });
    stats.processed++;
    if (late) stats.late++;
    if (timeSource !== "event") stats.noTimestamp++;

    const prediction = mode === "rule" ? null : await mlClient.predict(log);
    let fire = exceeded;
    if (mode === "ml") {
      if (prediction) fire = prediction.label;
      else stats.mlFallbacks++;
    }
    if (mode === "shadow") await compare(log, exceeded, prediction);

    if (fire && now() - time > maxAlertAgeMs) {
      stats.stale++;
      if (!staleLogged.has(log.service)) {
        staleLogged.add(log.service);
        logger.info({ service: log.service, ts: log.timestamp, ageMs: now() - time }, "detector: not paging for an old error (catching up on a backlog)");
      }
      return;
    }

    if (fire) {
      staleLogged.delete(log.service);
      stats.alerts++;
      // the incident's first/last-seen times are the error's own time, like the window
      const alert = buildAlert(log.service, log, entries, new Date(time).toISOString());
      if (prediction) alert.ml = { ...prediction, mode };
      await processAlert(alert);
    }

    function skip(reason) {
      stats.malformed++;
      logger.warn({ partition, offset: String(offset), reason }, "detector skipped a malformed message");
    }
  }

  // Shadow bookkeeping must never break detection: a failure here is logged and dropped.
  async function compare(log, ruleFlag, prediction) {
    const outcome = !prediction ? "ml_unavailable" : ruleFlag === prediction.label ? (ruleFlag ? "both_flag" : "both_quiet") : ruleFlag ? "rule_only" : "ml_only";
    try {
      await recordDecision(outcome);
      // one line per decision at debug level: lets a live run measure time to first flag
      // (scripts/liveShadowDelay.js); silent at the default info level
      logger.debug({ shadow: outcome, service: log.service, ts: log.timestamp, rule: ruleFlag, ml: prediction ? prediction.label : null, p: prediction?.probability ?? null }, "shadow decision");
      if (outcome === "rule_only" || outcome === "ml_only") {
        logger.info(
          { service: log.service, outcome, probability: prediction.probability, message: log.message },
          "shadow: rule and model disagree",
        );
      }
    } catch (err) {
      logger.warn({ err: err.message }, "shadow decision not recorded");
    }
  }

  return { handleMessage, stats };
}

module.exports = { createDetector };
