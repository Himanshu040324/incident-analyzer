// Kafka consumer feeding the burst detector. Runs as its own process (see apps/detector.js).
// Logic lives in detectorCore.js / windowCounter.js; this file wires the real clients.
const { Kafka } = require("kafkajs");
const { processAlert } = require("./alertEngine");
const { createWindowCounter, createRedisWindowStore } = require("./windowCounter");
const { createDetector } = require("./detectorCore");
const { connectMongo, closeMongo } = require("./config/mongo");
const redisClient = require("./config/redis");
const config = require("./config/env");
const logger = require("./logger");

const kafka = new Kafka({ brokers: config.kafka.brokers });
const consumer = kafka.consumer({ groupId: config.kafka.detectorGroupId });

// Window state lives in Redis, so a restart or rebalance doesn't forget recent errors.
const windowCounter = createWindowCounter({
  store: createRedisWindowStore(redisClient),
  windowMs: config.detector.windowMs,
  threshold: config.detector.errorThreshold,
});

const detector = createDetector({ windowCounter, processAlert, logger });

async function run() {
  await connectMongo();
  await consumer.connect();
  await consumer.subscribe({ topic: config.kafka.topic, fromBeginning: config.kafka.detectorFromBeginning });

  logger.info(
    `Anomaly detector watching for >${config.detector.errorThreshold} errors / ${config.detector.windowMs / 1000}s per service`,
  );

  await consumer.run({
    eachMessage: async ({ partition, message }) =>
      detector.handleMessage({ value: message.value, partition, offset: message.offset }),
  });
}

async function stop() {
  await consumer.disconnect();
  await closeMongo();
  await redisClient.quit();
}

module.exports = { run, stop };
