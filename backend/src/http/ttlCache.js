// Caches one async computation for ttlMs. Concurrent callers while it is being
// computed share the same promise, so a burst of requests costs one computation.
// A failed computation is not cached.
function createTtlCache(compute, { ttlMs, now = Date.now }) {
  let value;
  let expiresAt = 0;
  let inFlight = null;

  return async function get() {
    if (now() < expiresAt) return value;
    if (!inFlight) {
      inFlight = compute()
        .then((result) => {
          value = result;
          expiresAt = now() + ttlMs;
          return result;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };
}

module.exports = { createTtlCache };
