// Kafka -> Elasticsearch indexer. Runs as its own process (see apps/indexer.js).
const { Kafka } = require("kafkajs");
const config = require("./config/env");
const logger = require("./logger");
const redisClient = require("./config/redis");
const { esClient, INDEX_NAME, ensureIndex } = require("./config/elasticsearch");
const { createEventPublisher, EVENTS } = require("./events");

const kafka = new Kafka({ brokers: config.kafka.brokers });
const consumer = kafka.consumer({ groupId: config.kafka.indexerGroupId });
const publishEvent = createEventPublisher({ redis: redisClient, logger });

async function run() {
  await ensureIndex();
  await consumer.connect();
  await consumer.subscribe({ topic: config.kafka.topic, fromBeginning: false });

  logger.info(`Indexer consuming ${config.kafka.topic} -> Elasticsearch`);

  await consumer.run({
    eachMessage: async ({ message }) => {
      try {
        const log = JSON.parse(message.value.toString());
        await esClient.index({ index: INDEX_NAME, document: log });

        // Live feed: the API process relays this to dashboards.
        await publishEvent(EVENTS.NEW_LOG, log);
        logger.debug({ service: log.service, level: log.level }, "indexed log");
      } catch (err) {
        logger.error({ err }, "Failed to index log");
      }
    },
  });
}

async function stop() {
  await consumer.disconnect();
  await esClient.close();
  await redisClient.quit();
}

module.exports = { run, stop };
