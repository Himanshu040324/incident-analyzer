const { Kafka } = require("kafkajs");

const kafka = new Kafka({ brokers: ["localhost:9092"] });
const admin = kafka.admin();

const TOPIC_NAME = "logs.raw";
const NUM_PARTITIONS = 3;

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
    console.log(`✅ Created topic "${TOPIC_NAME}" with ${NUM_PARTITIONS} partitions`);
  } else {
    const metadata = await admin.fetchTopicMetadata({ topics: [TOPIC_NAME] });
    const partitionCount = metadata.topics[0].partitions.length;
    console.log(`ℹ️  Topic "${TOPIC_NAME}" already exists with ${partitionCount} partition(s)`);
  }

  await admin.disconnect();
}

module.exports = { ensureTopics, TOPIC_NAME, NUM_PARTITIONS };