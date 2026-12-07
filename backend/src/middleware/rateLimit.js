// Fixed-window rate limiter, per client IP, in process memory.
// Good enough for one API instance; with several instances each has its own budget
// (a shared Redis limiter would be the next step, see README limitations).
function createRateLimiter({ windowMs, max, now = Date.now, keyOf = (req) => req.ip }) {
  const hits = new Map(); // key -> { count, resetAt }

  const sweep = setInterval(() => {
    const t = now();
    for (const [key, h] of hits) if (h.resetAt <= t) hits.delete(key);
  }, Math.max(windowMs, 1000));
  sweep.unref(); // never keep the process alive

  function middleware(req, res, next) {
    const t = now();
    const key = keyOf(req) ?? "unknown";
    let h = hits.get(key);
    if (!h || h.resetAt <= t) {
      h = { count: 0, resetAt: t + windowMs };
      hits.set(key, h);
    }
    h.count += 1;

    res.set("RateLimit-Limit", String(max));
    res.set("RateLimit-Remaining", String(Math.max(max - h.count, 0)));
    res.set("RateLimit-Reset", String(Math.ceil((h.resetAt - t) / 1000)));

    if (h.count > max) {
      res.set("Retry-After", String(Math.ceil((h.resetAt - t) / 1000)));
      return res.status(429).json({ error: "Too many requests", code: "rate_limited" });
    }
    next();
  }

  middleware.stop = () => clearInterval(sweep);
  return middleware;
}

module.exports = { createRateLimiter };
