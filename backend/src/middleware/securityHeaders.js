// The handful of security headers that matter for a JSON API (the useful subset of what
// helmet sets). Written inline so the API needs no extra dependency.
function securityHeaders(req, res, next) {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-site",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Strict-Transport-Security": "max-age=15552000; includeSubDomains",
  });
  res.removeHeader("X-Powered-By");
  next();
}

module.exports = { securityHeaders };
