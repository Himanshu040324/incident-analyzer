// imports
const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");

// self
const { setIo } = require("./socket");
const { ensureTopics } = require("./config/ensureTopics");
const consumer = require("./consumer");
const anomalyDetector = require("./anomalyDetector");
const logsRouter = require("./routes/logs");
const incidentsRouter = require("./routes/incidents");
const app = express();

app.use(cors());
app.use("/api", logsRouter);
app.use("/api", incidentsRouter);

const httpServer = http.createServer(app);

const io = new Server(httpServer, {
  cors: { origin: "http://localhost:5173" },
});

// ⭐ This line is required
setIo(io);

ensureTopics()
  .then(() => {
    consumer.run().catch(console.error);
    anomalyDetector.run().catch(console.error);
  })
  .catch((err) => {
    console.error("❌ Failed to ensure Kafka topics:", err.message);
  });

io.on("connection", (socket) => {
  console.log(`🔌 Dashboard connected: ${socket.id}`);

  socket.on("disconnect", () => {
    console.log(`🔌 Dashboard disconnected: ${socket.id}`);
  });
});

const PORT = 4000;

httpServer.listen(PORT, () => {
  console.log(`🚀 API + WebSocket running on http://localhost:${PORT}`);
});
