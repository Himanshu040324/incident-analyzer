// Load test and latency probe for the running stack.
//
//   node loadtest.js --rate=500 --duration-s=60                 throughput + ingest-to-dashboard latency
//   node loadtest.js --probe=10                                  time from an error burst to a visible incident
//   options: --api=http://localhost:4000 --es=http://localhost:9200 --brokers=localhost:9092 --label=text
//
// Throughput run: sends --rate logs/s in 100 ms ticks (one Kafka batch per tick, spread over the
// simulator's services), watches the dashboard's Socket.IO feed for the same logs, samples consumer
// lag of both groups every second, waits for the pipeline to drain and then counts the documents
// that reached Elasticsearch. Prints one JSON result; nothing is stored.
const { Kafka, logLevel } = require("kafkajs");
const { io } = require("socket.io-client");

const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")).map(([k, v]) => [k, v ?? true]),
);
const API = args.api || "http://localhost:4000";
const ES = args.es || "http://localhost:9200";
const BROKERS = (args.brokers || process.env.KAFKA_BROKERS || "localhost:9092").split(",");
const TOPIC = process.env.KAFKA_TOPIC || "logs.raw";
const GROUPS = ["es-indexer-group", "anomaly-detector-group"];
const SERVICES = ["api-gateway", "order-service", "payment-service", "auth-service", "delivery-service"];

const kafka = new Kafka({ brokers: BROKERS, logLevel: logLevel.NOTHING });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null);

async function totalLag(admin) {
  const latest = await admin.fetchTopicOffsets(TOPIC);
  const out = {};
  for (const groupId of GROUPS) {
    const committed = await admin.fetchOffsets({ groupId, topics: [TOPIC] });
    let lag = 0;
    for (const { partition, offset } of committed[0].partitions) {
      const end = Number(latest.find((p) => p.partition === partition).offset);
      lag += Math.max(0, end - (Number(offset) < 0 ? 0 : Number(offset)));
    }
    out[groupId] = lag;
  }
  return out;
}

async function esCount(prefix) {
  const res = await fetch(`${ES}/logs-*/_count`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: { prefix: { traceId: prefix } } }),
  });
  return (await res.json()).count ?? 0;
}

async function throughput() {
  const rate = Number(args.rate || 200);
  const durationS = Number(args["duration-s"] || 30);
  const runId = `bench${Date.now().toString(36)}`;
  const producer = kafka.producer();
  const admin = kafka.admin();
  await Promise.all([producer.connect(), admin.connect()]);

  // dashboard side: latency of logs as the browser would receive them
  const latencies = [];
  const socket = io(API, { transports: ["websocket"] });
  await new Promise((res, rej) => {
    socket.on("connect", res);
    socket.on("connect_error", rej);
  });
  socket.on("new-logs", (batch) => {
    const now = Date.now();
    for (const l of batch) if (typeof l.traceId === "string" && l.traceId.startsWith(runId)) latencies.push(now - Date.parse(l.timestamp));
  });

  const lagSamples = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      try {
        lagSamples.push({ t: Date.now(), ...(await totalLag(admin)) });
      } catch {
        /* a sample may fail during a rebalance */
      }
      await sleep(1000);
    }
  })();

  let sent = 0;
  const tickMs = 100;
  const perTick = Math.max(1, Math.round((rate * tickMs) / 1000));
  const t0 = Date.now();
  let next = t0;
  while (Date.now() - t0 < durationS * 1000) {
    const ts = new Date().toISOString();
    const messages = Array.from({ length: perTick }, (_, i) => {
      const service = SERVICES[(sent + i) % SERVICES.length];
      const log = { service, level: "INFO", message: "Request handled", traceId: `${runId}-${sent + i}`, timestamp: ts };
      return { key: service, value: JSON.stringify(log) };
    });
    await producer.send({ topic: TOPIC, messages });
    sent += perTick;
    next += tickMs;
    const wait = next - Date.now();
    if (wait > 0) await sleep(wait);
  }
  const sendSeconds = (Date.now() - t0) / 1000;

  // drain: both groups caught up (lag 0) or 60 s
  const drainStart = Date.now();
  while (Date.now() - drainStart < 60000) {
    const lag = await totalLag(admin).catch(() => null);
    if (lag && GROUPS.every((g) => lag[g] === 0)) break;
    await sleep(500);
  }
  const drainSeconds = (Date.now() - drainStart) / 1000;
  await sleep(1500); // last relay flush
  sampling = false;
  await sampler;

  // ES refresh interval is 1 s
  await sleep(1500);
  const indexed = await esCount(runId);
  socket.close();
  await Promise.all([producer.disconnect(), admin.disconnect()]);

  latencies.sort((a, b) => a - b);
  const maxLag = (g) => Math.max(0, ...lagSamples.map((s) => s[g]));
  return {
    label: args.label || null,
    targetRate: rate,
    durationS,
    sent,
    achievedRate: Math.round(sent / sendSeconds),
    indexedInElasticsearch: indexed,
    lost: sent - indexed,
    drainSecondsAfterStop: Number(drainSeconds.toFixed(1)),
    maxLag: { indexer: maxLag("es-indexer-group"), detector: maxLag("anomaly-detector-group") },
    dashboard: {
      received: latencies.length,
      receivedShare: Number((latencies.length / sent).toFixed(3)),
      p50Ms: pct(latencies, 50),
      p95Ms: pct(latencies, 95),
      p99Ms: pct(latencies, 99),
      maxMs: latencies.at(-1) ?? null,
    },
  };
}

// Time from the first error of a burst to the incident being readable from the API.
async function probe() {
  const trials = Number(args.probe === true ? 10 : args.probe);
  const burst = Number(args.burst || 8);
  const producer = kafka.producer();
  await producer.connect();
  const runId = Date.now().toString(36);
  const results = [];

  for (let k = 0; k < trials; k++) {
    const service = `probe-${runId}-${k}`;
    const t0 = Date.now();
    // two minutes of calm traffic first would be realistic; a cold service is the worst case for the model
    const messages = Array.from({ length: burst }, (_, i) => ({
      key: service,
      value: JSON.stringify({ service, level: "ERROR", message: "Probe failure: upstream unavailable", traceId: `${service}-${i}`, timestamp: new Date().toISOString() }),
    }));
    await producer.send({ topic: TOPIC, messages });

    let ms = null;
    while (Date.now() - t0 < 10000) {
      const res = await fetch(`${API}/api/incidents?status=open&limit=200`).then((r) => r.json());
      if (res.some((i) => i.service === service)) {
        ms = Date.now() - t0;
        break;
      }
      await sleep(25);
    }
    results.push(ms);
    await sleep(500);
  }
  await producer.disconnect();
  const found = results.filter((x) => x !== null).sort((a, b) => a - b);
  return {
    label: args.label || null,
    burstSize: burst,
    trials,
    incidentCreated: found.length,
    p50Ms: pct(found, 50),
    p95Ms: pct(found, 95),
    maxMs: found.at(-1) ?? null,
    raw: results,
  };
}

(args.probe ? probe() : throughput())
  .then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(0);
  })
  .catch((e) => {
    console.error("load test failed:", e.message);
    process.exit(1);
  });
