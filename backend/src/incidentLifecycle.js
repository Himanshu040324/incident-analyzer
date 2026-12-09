// Incident state changes. Every function takes a Mongo collection so it can be
// unit-tested with a fake. All transitions are single atomic conditional updates.

const TRANSITIONS = {
  acknowledge: { from: "open", to: "acknowledged", stamp: "acknowledgedAt" },
  resolve: { from: "acknowledged", to: "resolved", stamp: "resolvedAt" },
};

const ACTIVE_STATUSES = ["open", "acknowledged"];
const SEVERITY_RANK = { INFO: 0, WARNING: 1, CRITICAL: 2 };
const rank = (s) => SEVERITY_RANK[s] ?? 0;

// Result: { ok: true, incident } | { ok: false, code: 'invalid_action' | 'not_found' | 'conflict', status? }
async function transitionIncident(collection, id, action, now = new Date()) {
  if (typeof action !== "string" || !Object.hasOwn(TRANSITIONS, action)) {
    return { ok: false, code: "invalid_action" };
  }
  const t = TRANSITIONS[action];

  // The status check is part of the filter, so two concurrent requests
  // cannot both succeed: exactly one matches.
  const updated = await collection.findOneAndUpdate(
    { _id: id, status: t.from },
    { $set: { status: t.to, [t.stamp]: now } },
    { returnDocument: "after" },
  );
  if (updated) return { ok: true, incident: updated };

  const current = await collection.findOne({ _id: id });
  if (!current) return { ok: false, code: "not_found" };
  return { ok: false, code: "conflict", status: current.status };
}

// A repeat of an alert whose incident is still active: bump it instead of
// opening a duplicate. Returns the updated incident, or null if none is active.
async function recordRecurrence(collection, fingerprint, alert) {
  const incident = await collection.findOneAndUpdate(
    { fingerprint, status: { $in: ACTIVE_STATUSES } },
    { $inc: { count: 1 }, $set: { lastSeenAt: new Date(alert.timestamp) } },
    { sort: { createdAt: -1 }, returnDocument: "after" },
  );
  if (!incident) return null;

  // Severity only ever goes up. Compare-and-set so a concurrent escalation isn't clobbered.
  if (rank(alert.severity) > rank(incident.severity)) {
    const escalated = await collection.updateOne(
      { _id: incident._id, severity: incident.severity },
      { $set: { severity: alert.severity } },
    );
    if (escalated.modifiedCount === 1) incident.severity = alert.severity;
  }
  return incident;
}

module.exports = { transitionIncident, recordRecurrence, TRANSITIONS, ACTIVE_STATUSES };

const VERDICTS = ["false_alarm", "confirmed"];

// Analyst feedback on whether an incident was real. Stored on the incident (the training signal
// for the next model) and can be changed later; the last verdict wins.
// Result: { ok: true, incident } | { ok: false, code: 'invalid_verdict' | 'not_found' }
async function recordFeedback(collection, id, verdict, note, now = new Date()) {
  if (typeof verdict !== "string" || !VERDICTS.includes(verdict)) return { ok: false, code: "invalid_verdict" };
  const cleanNote = typeof note === "string" ? note.trim().slice(0, 500) : "";
  const updated = await collection.findOneAndUpdate(
    { _id: id },
    { $set: { feedback: { verdict, note: cleanNote, at: now } } },
    { returnDocument: "after" },
  );
  return updated ? { ok: true, incident: updated } : { ok: false, code: "not_found" };
}
module.exports.recordFeedback = recordFeedback;
module.exports.VERDICTS = VERDICTS;
