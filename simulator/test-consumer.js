const { Kafka } = require("kafkajs");

const kafka = new Kafka({
  brokers: ["localhost:9092"],
});

const consumer = kafka.consumer({
  groupId: "test-group",
});

async function run() {
  try {
    await consumer.connect();

    await consumer.subscribe({
      topic: "logs.raw",
      fromBeginning: false,
    });

    console.log("✅ Listening for logs on 'logs.raw'...\n");

    await consumer.run({
      eachMessage: async ({ message }) => {
        try {
          const log = JSON.parse(message.value.toString());

          console.log(log);

          // or print selected fields:
          // console.log(
          //   `[${log.level}] ${log.service} | ${log.message} | traceId: ${log.traceId}`
          // );
        } catch (err) {
          console.error("Invalid JSON:", err.message);
        }
      },
    });
  } catch (err) {
    console.error("Consumer error:", err.message);
  }
}

run();


// command for terminal 1 - "node simulator/index.js"
// command for terminal 2 - "node simulator/test-consumer.js"