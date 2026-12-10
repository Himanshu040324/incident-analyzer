// Sliding-window error counter with pluggable state, scored by EVENT time.
//
// Semantics:
//  - an entry's time is the log's own timestamp (processing time if it has none, clamped so a
//    future timestamp is at most maxFutureSkewMs ahead of processing time)
//  - each service's window ends at its high-water mark: the latest event time seen for it.
//    Entries arriving out of order still count if they fall inside [mark - windowMs, mark]
//  - an entry exactly windowMs older than the mark is still counted
//  - an entry older than that is LATE: it is not added and never exceeds the threshold
//  - the threshold is exceeded when the count is strictly greater than `threshold`
//  - state is per service
//
// Why event time: scored by processing time, a backlog read in seconds after downtime looks
// like one burst, however spread out the errors really were (open item 8).
//
// Entries are keyed by `entry.id` (Kafka partition-offset in production), so the
// same message delivered twice is counted once. This makes at-least-once delivery safe.
const crypto = require("crypto");
const { normalizeMessage } = require("./fingerprint");

// In-memory store: tests and local single-process use.
function createMemoryWindowStore() {
  const windows = new Map(); // service -> { mark, entries: Map(id -> entry) }

  return {
    async add(service, entry, time, windowMs) {
      const w = windows.get(service) || { mark: -Infinity, entries: new Map() };
      w.mark = Math.max(w.mark, time);
      const late = time < w.mark - windowMs;
      if (!late) {
        const id = entry.id ?? crypto.randomUUID();
        w.entries.set(id, { ...entry, id, time });
      }
      for (const [id, e] of w.entries) if (e.time < w.mark - windowMs) w.entries.delete(id);
      windows.set(service, w);
      return { late, entries: [...w.entries.values()].sort((a, b) => a.time - b.time) };
    },
  };
}

// Add, high-water mark, prune and read in one step, so concurrent detector instances can't
// interleave. The mark is the highest score in the set (the set is never pruned past it).
const ADD_SCRIPT = `
local key = KEYS[1]
local t = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local top = redis.call('ZREVRANGE', key, 0, 0, 'WITHSCORES')
local mark = t
if top[2] and tonumber(top[2]) > mark then mark = tonumber(top[2]) end
local late = 0
if t < mark - windowMs then late = 1 else redis.call('ZADD', key, ARGV[1], ARGV[3]) end
redis.call('ZREMRANGEBYSCORE', key, '-inf', '(' .. string.format('%.0f', mark - windowMs))
redis.call('PEXPIRE', key, ARGV[4])
return {late, redis.call('ZRANGE', key, 0, -1, 'WITHSCORES')}
`;

// Redis store: one sorted set per service, score = event time (ms). State survives
// restarts and is shared by every detector instance.
function createRedisWindowStore(redis, { keyPrefix = "window:" } = {}) {
  return {
    async add(service, entry, time, windowMs) {
      const key = `${keyPrefix}${service}`;
      const id = entry.id ?? crypto.randomUUID();
      // The member excludes the time, so a redelivered message maps to the same member
      // (ZADD just rewrites the same score) instead of adding a second one.
      const member = JSON.stringify({
        id,
        message: entry.message,
        traceId: entry.traceId,
        level: entry.level,
        timestamp: entry.timestamp, // the log's own time (kept for root-cause ordering)
      });

      // idle services clean themselves up after two windows without errors
      const [late, flat] = await redis.eval(ADD_SCRIPT, 1, key, String(time), String(windowMs), member, String(windowMs * 2));

      const entries = [];
      for (let i = 0; i < flat.length; i += 2) {
        entries.push({ ...JSON.parse(flat[i]), time: Number(flat[i + 1]) });
      }
      return { late: Number(late) === 1, entries };
    },
  };
}

// The time an error is counted at: its own timestamp, or processing time if it has none.
function eventTime(timestamp, nowMs, maxFutureSkewMs) {
  const parsed = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  if (Number.isNaN(parsed)) return { time: nowMs, source: "processing" };
  if (parsed > nowMs + maxFutureSkewMs) return { time: nowMs + maxFutureSkewMs, source: "clamped" };
  return { time: parsed, source: "event" };
}

function createWindowCounter({ store, windowMs, threshold, now = Date.now, maxFutureSkewMs = 5000 }) {
  return {
    async record(service, entry) {
      const { time, source } = eventTime(entry.timestamp, now(), maxFutureSkewMs);
      const { entries, late } = await store.add(service, entry, time, windowMs);
      return { entries, late, time, timeSource: source, exceeded: !late && entries.length > threshold };
    },
  };
}

// Build the alert payload for a service whose window has been exceeded.
// The sampled traces are the incident's evidence for root-cause linking, so they come from
// errors of the SAME type as the one that fired (normalised message), not from whatever else the
// service logged in the window: an "Upstream payment-service failed" incident that sampled the
// service's routine errors got weak links to its real cause (open item 31). The window itself
// still counts every error of the service. Falls back to all entries if none match.
function buildAlert(service, log, entries, timestamp = new Date().toISOString()) {
  const type = normalizeMessage(log.message);
  const same = entries.filter((e) => normalizeMessage(e.message) === type);
  const sample = (same.length ? same : entries).slice(-5);
  return {
    service,
    errorType: log.message, // message acts as the error type (normalized in fingerprint.js)
    severity: entries.some((e) => e.level === "CRITICAL") ? "CRITICAL" : "WARNING",
    message: log.message,
    timestamp,
    count: entries.length,
    traceIds: sample.map((e) => e.traceId),
    // When each of those traces failed in THIS service. Root-cause linking needs it to
    // check that a dependency's error came first.
    traces: sample.map((e) => ({
      traceId: e.traceId,
      timestamp: e.timestamp ?? new Date(e.time).toISOString(),
    })),
  };
}

module.exports = { createWindowCounter, eventTime, createMemoryWindowStore, createRedisWindowStore, buildAlert };
