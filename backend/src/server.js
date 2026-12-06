// imports
const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");

// self
const config = require("./config/env");
const logger = require("./logger");
const { setIo } = require("./socket");
const { ensureTopics } = require("./config/ensureTopics");
const consumer = require("./consumer");
const anomalyDetector = require("./anomalyDetector");
const logsRouter = require("./routes/logs");
const incidentsRouter = require("./routes/incidents");
const app = express();

app.use(cors({ origin: config.api.corsOrigin }));
app.use("/api", logsRouter);
app.use("/api", incidentsRouter);

const httpServer = http.createServer(app);

const io = new Server(httpServer, {
  cors: { origin: config.api.corsOrigin },
});

setIo(io);

ensureTopics()
  .then(() => {
    consumer.run().catch((err) => logger.error({ err }, "Indexer crashed"));
    anomalyDetector.run().catch((err) => logger.error({ err }, "Detector crashed"));
  })
  .catch((err) => {
    logger.error({ err: err.message }, "Failed to ensure Kafka topics");
  });

io.on("connection", (socket) => {
  logger.debug({ id: socket.id }, "dashboard connected");

  socket.on("disconnect", () => {
    logger.debug({ id: socket.id }, "dashboard disconnected");
  });
});

const PORT = config.api.port;

httpServer.listen(PORT, () => {
  logger.info(`API + WebSocket listening on port ${PORT}`);
});
