const crypto = require("crypto");

// Identity of an alert, used as the Redis dedup key.
// NOTE: Phase 2b redefines this (drop severity, normalize the message).
function buildFingerprint(alert) {
  const key = `${alert.service}:${alert.errorType}:${alert.severity}`;
  return crypto.createHash("md5").update(key).digest("hex");
}

module.exports = { buildFingerprint };
