// Pure sliding-window error counter. No I/O, injectable clock, easy to test.
//
// Behaviour (kept identical to the original inline detector):
//  - entries older than windowMs are pruned (an entry exactly windowMs old is kept)
//  - the threshold is exceeded when the entry count is strictly greater than `threshold`
//  - state is tracked per service

function createWindowCounter({ windowMs, threshold, now = Date.now }) {
  // service -> array of { time, message, traceId, level }
  const windows = new Map();

  function record(service, { message, traceId, level }) {
    const t = now();
    const kept = (windows.get(service) || []).filter((e) => t - e.time <= windowMs);
    kept.push({ time: t, message, traceId, level });
    windows.set(service, kept);

    return { entries: kept, exceeded: kept.length > threshold };
  }

  function size(service) {
    return (windows.get(service) || []).length;
  }

  return { record, size };
}

// Build the alert payload for a service whose window has been exceeded.
function buildAlert(service, log, entries, timestamp = new Date().toISOString()) {
  return {
    service,
    errorType: log.message, // message acts as the error type (see Phase 2b for normalization)
    severity: entries.some((e) => e.level === "CRITICAL") ? "CRITICAL" : "WARNING",
    message: log.message,
    timestamp,
    count: entries.length,
    traceIds: entries.slice(-5).map((e) => e.traceId),
  };
}

module.exports = { createWindowCounter, buildAlert };
