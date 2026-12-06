const express = require("express");
const cors = require("cors");
const config = require("./config/env");
const logsRouter = require("./routes/logs");
const incidentsRouter = require("./routes/incidents");

// Express app without any side effects (no listening, no consumers), so tests can use it.
function createApp() {
  const app = express();
  app.use(cors({ origin: config.api.corsOrigin }));
  app.use(express.json());
  app.use("/api", logsRouter);
  app.use("/api", incidentsRouter);
  return app;
}

module.exports = { createApp };
