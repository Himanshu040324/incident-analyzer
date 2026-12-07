const { Kafka } = require("kafkajs");
const config = require("./env");
const logger = require("../logger");

const kafka = new Kafka({ brokers: config.kafka.brokers });

const TOPICS = [
  { topic: config.kafka.topic, numPartitions: config.kafka.partitions },
  // Dead-letter topic: low volume, one partition is enough.
  { topic: config.kafka.dlqTopic, numPartitions: 1 },
];

// Pure: decides what to create and what to warn about.
//   existing: Map<topic, partitionCount> of topics already on the broker
function planTopics(wanted, existing) {
  const missing = wanted.filter((t) => !existing.has(t.topic));
  const underPartitioned = wanted
    .filter((t) => existing.has(t.topic) && existing.get(t.topic) < t.numPartitions)
    .map((t) => ({ topic: t.topic, have: existing.get(t.topic), want: t.numPartitions }));
  return { missing, underPartitioned };
}

async function ensureTopics() {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const names = await admin.listTopics();
    const meta = names.length ? await admin.fetchTopicMetadata({ topics: TOPICS.map((t) => t.topic).filter((n) => names.includes(n)) }) : { topics: [] };
    const existing = new Map(meta.topics.map((t) => [t.name, t.partitions.length]));

    const { missing, underPartitioned } = planTopics(TOPICS, existing);

    if (missing.length > 0) {
      // Resolves false if another process created the topics first (we race the detector).
      const created = await admin.createTopics({
        topics: missing.map((t) => ({ ...t, replicationFactor: 1 })),
      });
      logger.info(
        { topics: missing.map((t) => t.topic) },
        created ? "created Kafka topics" : "Kafka topics were created concurrently by another process",
      );
    }

    for (const { topic, have, want } of underPartitioned) {
      logger.warn(
        { topic, have, want },
        `topic "${topic}" has fewer partitions than configured; consumer groups cannot scale past ${have}. ` +
          `Increase it with: kafka-topics --alter --topic ${topic} --partitions ${want}`,
      );
    }
  } finally {
    await admin.disconnect();
  }
}

module.exports = { ensureTopics, planTopics, TOPICS };
