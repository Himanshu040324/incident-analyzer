// Entry point: REST API + Socket.IO.   npm run api
// Does no Kafka consuming: live events arrive from the indexer/detector over Redis pub/sub.
const http = require("http");
const { Server } = require("socket.io");
const config = require("../config/env");
const logger = require("../logger");
const redisClient = require("../config/redis");
const { Kafka, logLevel } = require("kafkajs");
const { connectMongo, closeMongo, getDb } = require("../config/mongo");
const { esClient } = require("../config/elasticsearch");
const { createApp } = require("../app");
const { createEventRelay } = require("../events");
const { runService } = require("../lifecycle");

// What /readyz probes. The API itself only needs Mongo, Redis and Elasticsearch; Kafka is
// included because without it nothing new is being ingested.
function dependencyChecks() {
  const kafka = new Kafka({ brokers: config.kafka.brokers, clientId: "incident-analyzer-readyz", logLevel: logLevel.NOTHING });
  return {
    mongo: async () => {
      await getDb().command({ ping: 1 });
    },
    redis: async () => {
      await redisClient.ping();
    },
    elasticsearch: async () => {
      await esClient.ping();
    },
    kafka: async () => {
      const admin = kafka.admin();
      await admin.connect();
      try {
        await admin.listTopics();
      } finally {
        await admin.disconnect().catch(() => {});
      }
    },
  };
}

let httpServer;
let io;
let relay;
let subscriber;

runService("api", {
  start: async () => {
    await connectMongo();

    httpServer = http.createServer(createApp({ checks: dependencyChecks() }));
    io = new Server(httpServer, { cors: { origin: config.api.corsOrigin } });

    io.on("connection", (socket) => {
      logger.debug({ id: socket.id }, "dashboard connected");
      socket.on("disconnect", () => logger.debug({ id: socket.id }, "dashboard disconnected"));
    });

    // Pub/sub needs its own connection: a subscribed client can't run normal commands.
    subscriber = redisClient.duplicate();
    relay = createEventRelay({
      subscriber,
      emit: (event, payload) => io.emit(event, payload),
      logger,
    });
    await relay.start();

    await new Promise((resolve) => httpServer.listen(config.api.port, resolve));
    logger.info(`API + WebSocket listening on port ${config.api.port}`);
  },

  stop: async () => {
    await relay?.stop();
    subscriber?.disconnect();
    io?.close(); // also closes the underlying http server
    await closeMongo();
    await redisClient.quit();
  },
});
