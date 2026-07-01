const { Kafka } = require("kafkajs");
const {
  generateLog,
  generateTraceId,
  SERVICES,
} = require("./schema");

const kafka = new Kafka({
  brokers: ["localhost:9092"],
});

const producer = kafka.producer();

const serviceNames = Object.keys(SERVICES);

let chaosMode = false;

// Pick log level based on current mode
function pickLevel() {
  const rand = Math.random();

  if (chaosMode) {
    // 70% ERROR, 20% WARN, 10% INFO
    if (rand < 0.7) return "ERROR";
    if (rand < 0.9) return "WARN";
    return "INFO";
  }

  // 5% ERROR, 15% WARN, 80% INFO
  if (rand < 0.05) return "ERROR";
  if (rand < 0.2) return "WARN";
  return "INFO";
}

// Enable chaos mode for 30 seconds
function startChaosMode() {
  if (chaosMode) {
    console.log("⚠️ Chaos mode is already running.");
    return;
  }

  chaosMode = true;
  console.log("\n🔥 CHAOS MODE ENABLED (30 seconds)\n");

  setTimeout(() => {
    chaosMode = false;
    console.log("\n✅ CHAOS MODE DISABLED\n");
  }, 30000);
}

// Press ENTER to enable chaos mode
process.stdin.resume();
process.stdin.setEncoding("utf8");

console.log("Press ENTER anytime to start Chaos Mode.");

process.stdin.on("data", () => {
  startChaosMode();
});

async function connectProducer() {
  while (true) {
    try {
      await producer.connect();
      console.log("✅ Connected to Kafka");
      break;
    } catch (err) {
      console.error(
        "❌ Kafka not available. Retrying in 5 seconds..."
      );
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

async function run() {
  await connectProducer();

  console.log("🚀 Simulator started...\n");

  setInterval(async () => {
    const service =
      serviceNames[Math.floor(Math.random() * serviceNames.length)];

    const level = pickLevel();

    const traceId = generateTraceId();

    const log = generateLog(service, level, traceId);

    try {
      await producer.send({
        topic: "logs.raw",
        messages: [
          {
            key: log.service,
            value: JSON.stringify(log),
          },
        ],
      });

      console.log(
        `[${log.level}] ${log.service} -> ${log.message}`
      );
    } catch (err) {
      console.error("Kafka send failed:", err.message);
    }
  }, 500);
}

run();