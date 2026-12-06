// import
const { Kafka } = require("kafkajs");
const { processAlert } = require("./alertEngine");
const { createWindowCounter, buildAlert } = require("./windowCounter");
const { connectMongo, closeMongo } = require("./config/mongo");
const redisClient = require("./config/redis");
const config = require("./config/env");
const logger = require("./logger");

const kafka = new Kafka({ brokers: config.kafka.brokers });
const consumer = kafka.consumer({ groupId: config.kafka.detectorGroupId });

const WINDOW_MS = config.detector.windowMs;
const ERROR_THRESHOLD = config.detector.errorThreshold;

const windowCounter = createWindowCounter({
  windowMs: WINDOW_MS,
  threshold: ERROR_THRESHOLD,
});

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

      const { entries, exceeded } = windowCounter.record(log.service, log);

      if (exceeded) {
        await processAlert(buildAlert(log.service, log, entries));
      }
    },
  });
}

async function stop() {
  await consumer.disconnect();
  await closeMongo();
  await redisClient.quit();
}

module.exports = { run, stop };