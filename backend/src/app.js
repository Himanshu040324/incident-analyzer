const express = require("express");
const cors = require("cors");
const config = require("./config/env");
const logger = require("./logger");
const logsRouter = require("./routes/logs");
const incidentsRouter = require("./routes/incidents");
const { createHealthRouter } = require("./http/health");
const { notFoundHandler, createErrorHandler } = require("./http/errors");
const { securityHeaders } = require("./middleware/securityHeaders");
const { createRateLimiter } = require("./middleware/rateLimit");

// Express app without any side effects (no listening, no consumers), so tests can use it.
//   checks:      { name: async () => void } dependency probes for /readyz
//   rateLimiter: override for tests (default: from config)
function createApp({ checks = {}, rateLimiter } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.api.trustProxy);

  app.use(securityHeaders);
  app.use(
    cors({
      origin: config.api.corsOrigin,
      methods: ["GET", "POST", "PATCH", "OPTIONS"],
      allowedHeaders: ["Content-Type", "x-api-key"],
      exposedHeaders: ["X-Total-Count", "X-Page", "X-Limit"],
    }),
  );

  // Health probes are not rate limited (orchestrators poll them).
  app.use(createHealthRouter({ checks, timeoutMs: config.api.readyTimeoutMs }));

  app.use(
    "/api",
    rateLimiter ??
      createRateLimiter({ windowMs: config.api.rateLimitWindowMs, max: config.api.rateLimitMax }),
  );
  app.use(express.json({ limit: "10kb" }));
  app.use("/api", logsRouter);
  app.use("/api", incidentsRouter);

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));
  return app;
}

module.exports = { createApp };
