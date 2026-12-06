// imports
const { Kafka } = require("kafkajs");
const { generateLog, generateTraceId, SERVICES } = require("./schema");

// Kafka
const BROKERS = (process.env.KAFKA_BROKERS || "localhost:9092").split(",").map((b) => b.trim());
const TOPIC = process.env.KAFKA_TOPIC || "logs.raw";

const kafka = new Kafka({ brokers: BROKERS });

const producer = kafka.producer();

const serviceNames = Object.keys(SERVICES);

let chaosMode = false;

// -----------------------------
// Pick log level
// -----------------------------
function pickLevel() {
  const rand = Math.random();

  if (chaosMode) {
    if (rand < 0.7) return "ERROR";
    if (rand < 0.9) return "WARN";
    return "INFO";
  }

  if (rand < 0.05) return "ERROR";
  if (rand < 0.2) return "WARN";
  return "INFO";
}

// -----------------------------
// Chaos Mode
// -----------------------------
function startChaosMode() {
  if (chaosMode) {
    console.log("⚠️ Chaos mode already running.");
    return;
  }

  chaosMode = true;
  console.log("\n🔥 CHAOS MODE ENABLED (30 seconds)\n");

  setTimeout(() => {
    chaosMode = false;
    console.log("\n✅ CHAOS MODE DISABLED\n");
  }, 30000);
}

process.stdin.resume();
process.stdin.setEncoding("utf8");

console.log("Press ENTER anytime to start Chaos Mode.");

process.stdin.on("data", () => {
  startChaosMode();
});

// -----------------------------
// Connect Producer
// -----------------------------
async function connectProducer() {
  while (true) {
    try {
      await producer.connect();
      console.log("✅ Connected to Kafka");
      break;
    } catch (err) {
      console.log("❌ Kafka unavailable. Retrying...");
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

// -----------------------------
// Publish one log
// -----------------------------
async function publishLog(log) {
  await producer.send({
    topic: TOPIC,
    messages: [
      {
        key: log.service,
        value: JSON.stringify(log),
      },
    ],
  });

  console.log(`[${log.level}] ${log.service} -> ${log.message} (${log.traceId.slice(0,8)})`);
}

// -----------------------------
// Generate ONE distributed request
// -----------------------------
async function generateRequestFlow() {

  // Every request gets ONE trace id
  const traceId = generateTraceId();

  // Random path length (2-4 services)
  const flowLength = Math.floor(Math.random() * 3) + 2;

  // Shuffle services
  const shuffled = [...serviceNames].sort(() => Math.random() - 0.5);

  const selectedServices = shuffled.slice(0, flowLength);

  let firstErrorOccurred = false;

  for (const service of selectedServices) {

    let level;

    if (chaosMode) {

      // First service fails most often
      if (!firstErrorOccurred && Math.random() < 0.8) {
        level = "ERROR";
        firstErrorOccurred = true;
      }

      // Downstream services fail because upstream failed
      else if (firstErrorOccurred && Math.random() < 0.7) {
        level = "ERROR";
      }

      else {
        level = Math.random() < 0.5 ? "WARN" : "INFO";
      }

    } else {
      level = pickLevel();
    }

    const log = generateLog(service, level, traceId);

    await publishLog(log);

    // Small delay between services
    await new Promise((r) =>
      setTimeout(r, Math.floor(Math.random() * 300) + 150)
    );
  }
}

// -----------------------------
// Main
// -----------------------------
async function run() {

  await connectProducer();

  console.log("🚀 Simulator started...\n");

  setInterval(async () => {

    try {

      await generateRequestFlow();

    } catch (err) {

      console.error("Kafka send failed:", err.message);

    }

  }, 500);
}

run();