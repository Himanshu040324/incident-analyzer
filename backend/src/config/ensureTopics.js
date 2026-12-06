const { Kafka } = require("kafkajs");
const config = require("./env");
const logger = require("../logger");

const kafka = new Kafka({ brokers: config.kafka.brokers });
const admin = kafka.admin();

const TOPIC_NAME = config.kafka.topic;
const NUM_PARTITIONS = config.kafka.partitions;

async function ensureTopics() {
  await admin.connect();

  const existingTopics = await admin.listTopics();

  if (!existingTopics.includes(TOPIC_NAME)) {
    await admin.createTopics({
      topics: [
        {
          topic: TOPIC_NAME,
          numPartitions: NUM_PARTITIONS,
          replicationFactor: 1,
        },
      ],
    });
    logger.info(`Created topic "${TOPIC_NAME}" with ${NUM_PARTITIONS} partitions`);
  } else {
    const metadata = await admin.fetchTopicMetadata({ topics: [TOPIC_NAME] });
    const partitionCount = metadata.topics[0].partitions.length;
    logger.info(`Topic "${TOPIC_NAME}" already exists with ${partitionCount} partition(s)`);
  }

  await admin.disconnect();
}

module.exports = { ensureTopics, TOPIC_NAME, NUM_PARTITIONS };