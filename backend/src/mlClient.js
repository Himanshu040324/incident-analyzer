// Client for the ML scoring service (ml/serving). It must never become a single point of failure:
//  - every call has a short timeout,
//  - predict() never throws, it returns null and the detector falls back to the rule,
//  - after a few consecutive failures a circuit breaker stops calling for a cooldown, so a dead
//    service costs one timeout per cooldown, not one per log.
//
// The service computes features from the stream, so it needs every log, not just errors. Non-error
// logs are buffered here (observe) and ride along on the next error's request.
function createMlClient({
  url,
  timeoutMs,
  featureSchemaVersion,
  failureThreshold = 3,
  cooldownMs = 10000,
  maxPending = 500,
  fetchImpl = fetch,
  now = Date.now,
  logger,
}) {
  let pending = [];
  let failures = 0;
  let openUntil = 0;
  const stats = { calls: 0, ok: 0, failed: 0, skippedBreakerOpen: 0, schemaMismatch: 0 };

  const wire = (log) => ({
    service: log.service,
    level: log.level,
    message: log.message ?? null,
    traceId: log.traceId ?? null,
    timestamp: log.timestamp || new Date(now()).toISOString(),
  });

  function observe(log) {
    if (now() < openUntil) return; // service is down: don't build a backlog to replay
    pending.push(wire(log));
    if (pending.length > maxPending) pending.shift();
  }

  function fail(reason) {
    stats.failed++;
    failures++;
    if (failures >= failureThreshold && now() >= openUntil) {
      openUntil = now() + cooldownMs;
      logger?.warn({ reason, cooldownMs }, "ML service unavailable, detector falls back to the rule");
    }
    return null;
  }

  // Returns { probability, label, modelVersion, threshold, topFeatures } or null.
  async function predict(log) {
    if (now() < openUntil) {
      pending = [];
      stats.skippedBreakerOpen++;
      return null;
    }
    const logs = [...pending, wire(log)];
    pending = [];
    stats.calls++;
    try {
      const res = await fetchImpl(`${url}/predict`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureSchemaVersion, logs }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 409) {
        stats.schemaMismatch++;
        logger?.error({ status: res.status }, "ML service feature schema differs from this detector; ignoring the model");
        return fail("feature schema mismatch");
      }
      if (!res.ok) return fail(`HTTP ${res.status}`);
      const body = await res.json();
      const prediction = Array.isArray(body.predictions) ? body.predictions[logs.length - 1] : null;
      if (!prediction || typeof prediction.probability !== "number" || typeof prediction.label !== "boolean") {
        return fail("malformed response");
      }
      failures = 0;
      stats.ok++;
      return prediction;
    } catch (err) {
      return fail(err.name === "TimeoutError" ? "timeout" : err.message);
    }
  }

  // Startup check: one GET /healthz with a generous timeout. It opens the connection (DNS, TCP,
  // fetch's own first-use cost) before the first real predict, reports which model is served,
  // and warns early about a schema mismatch. It sends no logs, so the service's stream state is
  // untouched, and it never throws: a missing service only means the rule answers for now.
  async function warmUp({ timeoutMs: warmTimeoutMs = 5000 } = {}) {
    const started = now();
    try {
      const res = await fetchImpl(`${url}/healthz`, { signal: AbortSignal.timeout(warmTimeoutMs) });
      const body = res.ok ? await res.json() : {};
      const result = { ok: res.ok, ms: now() - started, modelVersion: body.modelVersion ?? null, featureSchemaVersion: body.featureSchemaVersion ?? null, serviceWarmupMs: body.warmupMs ?? null };
      if (result.ok && result.featureSchemaVersion !== null && result.featureSchemaVersion !== featureSchemaVersion) {
        logger?.error({ served: result.featureSchemaVersion, expected: featureSchemaVersion }, "ML service serves a different feature schema; every prediction will be refused (set ML_FEATURE_SCHEMA_VERSION)");
      } else {
        logger?.info(result, "ML service warm-up");
      }
      return result;
    } catch (err) {
      logger?.warn({ err: err.message }, "ML service not reachable at startup; the rule answers until it is");
      return { ok: false, ms: now() - started, error: err.message };
    }
  }

  return { observe, predict, warmUp, stats };
}

module.exports = { createMlClient };
