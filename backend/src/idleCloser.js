// Closes incidents that have gone quiet.
//
// Without this an incident stays open forever and swallows every later burst of the same
// error as a "recurrence", however old it is. An incident is idle when nothing has been
// recorded on it (lastSeenAt, else firstSeenAt) for idleMs. Closing is an automatic
// resolve: status "resolved", resolvedBy "auto", and resolvedAt = the last time it was
// seen, so MTTR measures how long the errors lasted, not how long nobody looked.

const ACTIVE = ["open", "acknowledged"];

// Mongo filter for "active and idle since before `cutoff`". Incidents saved before
// lastSeenAt existed fall back to firstSeenAt.
function idleFilter(cutoff) {
  return {
    status: { $in: ACTIVE },
    $or: [{ lastSeenAt: { $lt: cutoff } }, { lastSeenAt: { $exists: false }, firstSeenAt: { $lt: cutoff } }],
  };
}

// Aggregation-pipeline update applied to every idle incident.
const CLOSE_UPDATE = [
  {
    $set: {
      status: "resolved",
      resolvedAt: { $ifNull: ["$lastSeenAt", "$firstSeenAt"] },
      resolvedBy: "auto",
    },
  },
];

// close(cutoff) -> number of incidents closed (wired to Mongo in anomalyDetector.js)
function createIdleCloser({ close, idleMs, intervalMs, now = Date.now, logger }) {
  let timer = null;
  let inFlight = Promise.resolve();
  let running = false;

  async function closeOnce() {
    const closed = await close(new Date(now() - idleMs));
    if (closed > 0) logger.info({ closed }, "auto-closed idle incidents");
    return closed;
  }

  return {
    closeOnce,
    start() {
      timer = setInterval(() => {
        if (running) return;
        running = true;
        inFlight = closeOnce()
          .catch((err) => logger.error({ err: err.message }, "idle-incident sweep failed"))
          .finally(() => {
            running = false;
          });
      }, intervalMs);
      timer.unref?.();
    },
    async stop() {
      clearInterval(timer);
      timer = null;
      await inFlight;
    },
  };
}

module.exports = { createIdleCloser, idleFilter, CLOSE_UPDATE };
