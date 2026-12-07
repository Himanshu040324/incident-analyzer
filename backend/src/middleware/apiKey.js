const crypto = require("crypto");

// Guards mutating routes with a shared secret in the `x-api-key` header.
// With no key configured the guard is a no-op (local development); config/env.js
// refuses to start in production without one.
function requireApiKey(expected) {
  const want = expected ? crypto.createHash("sha256").update(expected).digest() : null;

  return (req, res, next) => {
    if (!want) return next();

    const got = req.get("x-api-key");
    // Hash both sides so the comparison is constant-time whatever the lengths.
    const ok = typeof got === "string" && crypto.timingSafeEqual(crypto.createHash("sha256").update(got).digest(), want);
    if (!ok) return res.status(401).json({ error: "Missing or invalid API key", code: "unauthorized" });
    next();
  };
}

module.exports = { requireApiKey };
