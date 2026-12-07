// "Alerts suppressed as duplicates" for the dashboard, kept as one counter per hour:
//   suppressed:hour:<hours since epoch>   (INCR on every suppression, expires after 25 h)
// The summary endpoint sums the last 24 of them with one MGET, instead of SCANning every
// per-fingerprint key on each request.
const HOUR_MS = 3600 * 1000;
const WINDOW_HOURS = 24;
const TTL_SECONDS = (WINDOW_HOURS + 1) * 3600;

const hourOf = (nowMs) => Math.floor(nowMs / HOUR_MS);
const keyForHour = (hour) => `suppressed:hour:${hour}`;

async function recordSuppressed(redis, now = Date.now()) {
  const key = keyForHour(hourOf(now));
  await redis.incr(key);
  await redis.expire(key, TTL_SECONDS);
}

async function sumSuppressed(redis, now = Date.now()) {
  const current = hourOf(now);
  const keys = Array.from({ length: WINDOW_HOURS }, (_, i) => keyForHour(current - i));
  const values = await redis.mget(keys);
  return values.reduce((sum, v) => sum + Number(v || 0), 0);
}

module.exports = { recordSuppressed, sumSuppressed, keyForHour, WINDOW_HOURS };
