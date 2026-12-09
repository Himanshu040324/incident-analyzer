const crypto = require("crypto");

// Collapse the variable parts of a message so that
// "timeout after 3021ms" and "timeout after 2987ms" are the same error type.
function normalizeMessage(message) {
  return String(message ?? "")
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<ip>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/g, "<id>") // long hex ids (must contain a digit)
    .replace(/\d+(?:\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

// Identity of an alert, used as the Redis dedup key and to match recurrences
// to an open incident. Deliberately excludes severity: an escalation from
// WARNING to CRITICAL is the same incident getting worse, not a new one.
function buildFingerprint(alert) {
  const key = `${alert.service}:${normalizeMessage(alert.errorType)}`;
  return crypto.createHash("md5").update(key).digest("hex");
}

module.exports = { buildFingerprint, normalizeMessage };
