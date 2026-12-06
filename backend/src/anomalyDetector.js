// import
const { Kafka } = require("kafkajs");
const { processAlert } = require("./alertEngine");
const { connectMongo } = require("./config/mongo");
const config = require("./config/env");
const logger = require("./logger");

const kafka = new Kafka({ brokers: config.kafka.brokers });
const consumer = kafka.consumer({ groupId: config.kafka.detectorGroupId });

const WINDOW_MS = config.detector.windowMs;
const ERROR_THRESHOLD = config.detector.errorThreshold;

// service -> array of { time, message, traceId, level }
const errorWindows = new Map();

function pruneOld(entries, now) {
  return entries.filter((e) => now - e.time <= WINDOW_MS);
}

async function run() {
  // Connect to MongoDB before processing alerts
  await connectMongo();
  await consumer.connect();
  await consumer.subscribe({ topic: config.kafka.topic, fromBeginning: false });

  logger.info(
    `Anomaly detector watching for >${ERROR_THRESHOLD} errors / ${WINDOW_MS / 1000}s per service`
  );

  await consumer.run({
    eachMessage: async ({ message }) => {
      const log = JSON.parse(message.value.toString());

      // Only consider ERROR and CRITICAL logs
      if (log.level !== "ERROR" && log.level !== "CRITICAL") return;

      const now = Date.now();

      const existing = errorWindows.get(log.service) || [];
      const pruned = pruneOld(existing, now);

      pruned.push({
        time: now,
        message: log.message,
        traceId: log.traceId,
        level: log.level,
      });

      errorWindows.set(log.service, pruned);

      if (pruned.length > ERROR_THRESHOLD) {
        const alert = {
          service: log.service,
          errorType: log.message, // Message acts as error type
          severity: pruned.some((e) => e.level === "CRITICAL")
            ? "CRITICAL"
            : "WARNING",
          message: log.message,
          timestamp: new Date().toISOString(),
          count: pruned.length,
          traceIds: pruned.slice(-5).map((e) => e.traceId),
        };

        await processAlert(alert);
      }
    },
  });
}

module.exports = { run };