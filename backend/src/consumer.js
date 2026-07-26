// imports
const { Kafka } = require("kafkajs");
const { esClient, INDEX_NAME, ensureIndex } = require("./config/elasticsearch");
const kafka = new Kafka({ brokers: ["localhost:9092"] });
const consumer = kafka.consumer({ groupId: "es-indexer-group" });
const { getIo } = require("./socket");

async function run() {
  await ensureIndex();
  await consumer.connect();
  await consumer.subscribe({ topic: "logs.raw", fromBeginning: false });

  console.log("📥 Consumer indexing logs.raw → Elasticsearch...\n");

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
        console.log(`[INDEXED] ${log.service} | ${log.level} | ${log.message}`);
      } catch (err) {
        console.error("❌ Failed to index log:", err.message);
      }
    },
  });
}

module.exports = { run };
