// imports
const { Kafka } = require("kafkajs");
const fs = require("fs");
const path = require("path");
const { generateLog, generateTraceId } = require("./schema");
const { createGraph, planRequest } = require("./flow");

// Kafka
const BROKERS = (process.env.KAFKA_BROKERS || "localhost:9092").split(",").map((b) => b.trim());
const TOPIC = process.env.KAFKA_TOPIC || "logs.raw";

const kafka = new Kafka({ brokers: BROKERS });

const producer = kafka.producer();

// -----------------------------
// Topology + chaos
// -----------------------------
const topologyFile = process.env.TOPOLOGY_PATH || path.resolve(__dirname, "../topology.json");
const graph = createGraph(JSON.parse(fs.readFileSync(topologyFile, "utf8")));

// Command line: node index.js --chaos-root=payment-service --chaos-after=20 --chaos-duration=30
//   --chaos-root      service to break (default: a random one that other services depend on)
//   --chaos-after     start chaos automatically after N seconds (default: only when you press ENTER)
//   --chaos-duration  seconds the failure lasts (default 30)
//   --interval-ms     time between new requests (default 500)
// Ground truth (which service was broken, and when) is appended to $TRUTH_FILE if set.
const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")).map(([k, v]) => [k, v ?? true]),
);
const CHAOS_DURATION_MS = Number(args["chaos-duration"] || 30) * 1000;
const INTERVAL_MS = Number(args["interval-ms"] || 500);

let chaos = null; // { root } while a failure is active

function recordTruth(event) {
  if (process.env.TRUTH_FILE) fs.appendFileSync(process.env.TRUTH_FILE, JSON.stringify(event) + "\n");
}

function startChaos() {
  if (chaos) {
    console.log("⚠️ Chaos already running.");
    return;
  }
  const root =
    args["chaos-root"] ||
    pickRandom(graph.services.filter((s) => graph.services.some((o) => graph.deps[o].includes(s))));
  if (!graph.services.includes(root)) {
    console.log(`❌ Unknown service "${root}". Known: ${graph.services.join(", ")}`);
    return;
  }

  chaos = { root };
  recordTruth({ event: "chaos_start", root, at: new Date().toISOString(), durationMs: CHAOS_DURATION_MS });
  console.log(`\n🔥 CHAOS: ${root} is failing for ${CHAOS_DURATION_MS / 1000}s (callers will fail because of it)\n`);

  setTimeout(() => {
    recordTruth({ event: "chaos_end", root, at: new Date().toISOString() });
    chaos = null;
    console.log("\n✅ CHAOS ENDED\n");
  }, CHAOS_DURATION_MS);
}

const pickRandom = (arr) => arr[Math.floor(Math.random() * arr.length)];

process.stdin.resume();
process.stdin.setEncoding("utf8");
console.log("Press ENTER anytime to start Chaos Mode.");
process.stdin.on("data", startChaos);
if (args["chaos-after"]) setTimeout(startChaos, Number(args["chaos-after"]) * 1000);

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
// TRACE_PREFIX (optional, for live checks): trace ids become <prefix>f-<uuid> when the request
// carried the injected failure and <prefix>n-<uuid> otherwise, so a script can tell which
// outage an incident's evidence came from when two simulators run at once.
const TRACE_PREFIX = process.env.TRACE_PREFIX || "";

async function generateRequestFlow() {
  const plan = planRequest(graph, Math.random, chaos);
  const carried = chaos && plan.some((s) => s.level === "ERROR" && (s.service === chaos.root || s.cascadeFrom));
  // every request gets ONE trace id
  const traceId = TRACE_PREFIX ? `${TRACE_PREFIX}${carried ? "f" : "n"}-${generateTraceId()}` : generateTraceId();

  for (const step of plan) {
    const message = step.cascadeFrom ? `Upstream ${step.cascadeFrom} failed` : null;
    await publishLog(generateLog(step.service, step.level, traceId, message));

    // small delay between services (callee logs before its caller)
    await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 300) + 150));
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

  }, INTERVAL_MS);
}

run();