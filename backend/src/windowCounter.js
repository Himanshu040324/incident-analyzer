// Sliding-window error counter with pluggable state.
//
// Semantics (unchanged since the original in-memory detector):
//  - an entry exactly windowMs old is still counted
//  - the threshold is exceeded when the count is strictly greater than `threshold`
//  - state is per service
//
// Entries are keyed by `entry.id` (Kafka partition-offset in production), so the
// same message delivered twice is counted once. This makes at-least-once delivery safe.
const crypto = require("crypto");

// In-memory store: tests and local single-process use.
function createMemoryWindowStore() {
  const windows = new Map(); // service -> Map(id -> { id, time, message, traceId, level })

  return {
    async add(service, entry, now, windowMs) {
      const w = windows.get(service) || new Map();
      for (const [id, e] of w) if (now - e.time > windowMs) w.delete(id);
      const id = entry.id ?? crypto.randomUUID();
      w.set(id, { ...entry, id, time: now });
      windows.set(service, w);
      return [...w.values()].sort((a, b) => a.time - b.time);
    },
  };
}

// Redis store: one sorted set per service, score = event time (ms). State survives
// restarts and is shared by every detector instance. MULTI makes prune+add+read atomic.
function createRedisWindowStore(redis, { keyPrefix = "window:" } = {}) {
  return {
    async add(service, entry, now, windowMs) {
      const key = `${keyPrefix}${service}`;
      const id = entry.id ?? crypto.randomUUID();
      // The member excludes the time, so a redelivered message maps to the same member
      // (ZADD just refreshes its score) instead of adding a second one.
      const member = JSON.stringify({
        id,
        message: entry.message,
        traceId: entry.traceId,
        level: entry.level,
        timestamp: entry.timestamp, // the log's own time (kept for root-cause ordering)
      });

      const results = await redis
        .multi()
        .zremrangebyscore(key, "-inf", `(${now - windowMs}`) // drop entries strictly older than the window
        .zadd(key, now, member)
        .zrange(key, 0, -1, "WITHSCORES")
        .pexpire(key, windowMs * 2) // idle services clean themselves up
        .exec();

      for (const [err] of results) if (err) throw err;

      const flat = results[2][1]; // [member, score, member, score, ...]
      const entries = [];
      for (let i = 0; i < flat.length; i += 2) {
        entries.push({ ...JSON.parse(flat[i]), time: Number(flat[i + 1]) });
      }
      return entries;
    },
  };
}

function createWindowCounter({ store, windowMs, threshold, now = Date.now }) {
  return {
    async record(service, entry) {
      const entries = await store.add(service, entry, now(), windowMs);
      return { entries, exceeded: entries.length > threshold };
    },
  };
}

// Build the alert payload for a service whose window has been exceeded.
function buildAlert(service, log, entries, timestamp = new Date().toISOString()) {
  return {
    service,
    errorType: log.message, // message acts as the error type (normalized in fingerprint.js)
    severity: entries.some((e) => e.level === "CRITICAL") ? "CRITICAL" : "WARNING",
    message: log.message,
    timestamp,
    count: entries.length,
    traceIds: entries.slice(-5).map((e) => e.traceId),
    // When each of those traces failed in THIS service. Root-cause linking needs it to
    // check that a dependency's error came first.
    traces: entries.slice(-5).map((e) => ({
      traceId: e.traceId,
      timestamp: e.timestamp ?? new Date(e.time).toISOString(),
    })),
  };
}

module.exports = { createWindowCounter, createMemoryWindowStore, createRedisWindowStore, buildAlert };
