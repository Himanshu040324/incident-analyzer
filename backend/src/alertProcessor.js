const { buildFingerprint } = require("./fingerprint");
const { recordRecurrence } = require("./incidentLifecycle");
const { recordSuppressed } = require("./suppressedCounter");

// Alert -> incident pipeline with all I/O injected (see alertEngine.js for wiring).
//
// Order matters:
//  1. claim the dedup key atomically (SET NX EX) -- exactly one concurrent caller wins
//  2. persist the incident (with linkedAt: null, the to-do marker for root-cause linking)
//  3. only then notify; a failed notification never undoes the incident
// If persisting fails, the claim is released so the next alert can retry.
function createAlertProcessor({ redis, getCollection, notify, logger, dedupTtlSeconds }) {
  async function countSuppressed(fingerprint) {
    const key = `suppressed:${fingerprint}`;
    await redis.incr(key);
    await redis.expire(key, 3600); // keep 1h for the dashboard
    await recordSuppressed(redis); // hourly total behind /api/analytics/summary
  }

  async function createIncident(collection, alert, fingerprint) {
    const firstSeenAt = new Date(alert.timestamp);
    const incident = {
      fingerprint,
      service: alert.service,
      errorType: alert.errorType,
      severity: alert.severity,
      message: alert.message,
      firstSeenAt,
      lastSeenAt: firstSeenAt,
      acknowledgedAt: null,
      resolvedAt: null,
      count: alert.count,
      traceIds: alert.traceIds || [],
      traces: alert.traces || [],
      // Why the ML detector flagged it (absent when the rule alone decided): probability,
      // model version and the features that pushed the score up. Shown in the incident drawer.
      ...(alert.ml ? { ml: alert.ml } : {}),
      linkedAt: null, // set by the link sweeper once root-cause linking has run
      status: "open",
      createdAt: new Date(),
    };
    const result = await collection.insertOne(incident);
    return { _id: result.insertedId, ...incident };
  }

  async function safely(label, fn) {
    try {
      await fn();
    } catch (err) {
      logger.error({ err: err.message }, `${label} failed`);
    }
  }

  async function processAlert(alert) {
    const fingerprint = buildFingerprint(alert);
    const key = `alert:${fingerprint}`;
    const collection = getCollection();

    const claimed = await redis.set(
      key,
      JSON.stringify({ firedAt: Date.now(), service: alert.service, errorType: alert.errorType }),
      "EX",
      dedupTtlSeconds,
      "NX",
    );

    if (claimed !== "OK") {
      logger.debug({ service: alert.service, errorType: alert.errorType }, "alert suppressed (duplicate)");
      await countSuppressed(fingerprint);
      await recordRecurrence(collection, fingerprint, alert);
      return { action: "suppressed", fingerprint };
    }

    let incident;
    try {
      // The dedup key may have expired while the incident is still open:
      // that is a recurrence, not a new incident.
      const existing = await recordRecurrence(collection, fingerprint, alert);
      if (existing) {
        logger.info({ incidentId: String(existing._id) }, "recurrence recorded on open incident");
        return { action: "updated", fingerprint, incident: existing };
      }
      incident = await createIncident(collection, alert, fingerprint);
    } catch (err) {
      await redis.del(key).catch(() => {});
      throw err;
    }

    await safely("notify", () => notify(incident));
    return { action: "created", fingerprint, incident };
  }

  return { processAlert };
}

module.exports = { createAlertProcessor };
