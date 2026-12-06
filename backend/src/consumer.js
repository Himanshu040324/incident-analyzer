// imports
const { Kafka } = require("kafkajs");
const config = require("./config/env");
const logger = require("./logger");
const { esClient, INDEX_NAME, ensureIndex } = require("./config/elasticsearch");
const kafka = new Kafka({ brokers: config.kafka.brokers });
const consumer = kafka.consumer({ groupId: config.kafka.indexerGroupId });
const { getIo } = require("./socket");

async function run() {
  await ensureIndex();
  await consumer.connect();
  await consumer.subscribe({ topic: config.kafka.topic, fromBeginning: false });

  logger.info(`Indexer consuming ${config.kafka.topic} -> Elasticsearch`);

  await consumer.run({
    eachMessage: async ({ message }) => {
      try {
        const log = JSON.parse(message.value.toString());
        await esClient.index({
          index: INDEX_NAME,
          document: log,
        });

        // inside eachMessage, after indexing:
        try {
          getIo().emit("new-log", log);
        } catch (e) {
          // socket not initialized if consumer run standalone — safe to ignore
        }
        logger.debug({ service: log.service, level: log.level }, "indexed log");
      } catch (err) {
        logger.error({ err }, "Failed to index log");
      }
    },
  });
}

module.exports = { run };
