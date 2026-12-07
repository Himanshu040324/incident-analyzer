// Kafka -> Elasticsearch indexer. Runs as its own process (see apps/indexer.js).
// The logic lives in indexerCore.js; this file only wires real clients to it.
const { Kafka } = require("kafkajs");
const config = require("./config/env");
const logger = require("./logger");
const redisClient = require("./config/redis");
const { esClient, INDEX_NAME, ensureIndex } = require("./config/elasticsearch");
const { createEventPublisher, EVENTS } = require("./events");
const { createBatchProcessor, handleBatch, toDlqMessages } = require("./indexerCore");

const kafka = new Kafka({ brokers: config.kafka.brokers });
const consumer = kafka.consumer({
  groupId: config.kafka.indexerGroupId,
  maxWaitTimeInMs: config.indexer.maxWaitMs,
});
const producer = kafka.producer();
const publishEvent = createEventPublisher({ redis: redisClient, logger });

const processor = createBatchProcessor({
  bulk: (params) => esClient.bulk(params),
  publishLog: (log) => publishEvent(EVENTS.NEW_LOG, log),
  sendToDlq: async (dead) => {
    await producer.send({ topic: config.kafka.dlqTopic, messages: toDlqMessages(dead) });
    logger.warn({ count: dead.length, topic: config.kafka.dlqTopic }, "messages sent to dead-letter topic");
  },
  indexName: INDEX_NAME,
  topic: config.kafka.topic,
  retry: { retries: config.indexer.maxRetries, baseMs: config.indexer.retryBaseMs },
  logger,
});

async function run() {
  await ensureIndex();
  await producer.connect();
  await consumer.connect();
  await consumer.subscribe({ topic: config.kafka.topic, fromBeginning: false });

  logger.info(
    `Indexer consuming ${config.kafka.topic} -> Elasticsearch (bulk ${config.indexer.bulkSize}, wait ${config.indexer.maxWaitMs}ms)`,
  );

  await consumer.run({
    // We resolve offsets ourselves, only after a chunk is safely indexed.
    eachBatchAutoResolve: false,
    eachBatch: (payload) => handleBatch(payload, processor, config.indexer.bulkSize),
  });
}

// consumer.disconnect() waits for the in-flight batch, then commits resolved offsets.
async function stop() {
  await consumer.disconnect();
  await producer.disconnect();
  await esClient.close();
  await redisClient.quit();
}

module.exports = { run, stop };
