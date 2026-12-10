// Live check for overlapping outages (open item 31) against the RUNNING stack.
//
//   node scripts/liveOverlap.js [--pairs=24] [--api=http://localhost:4000] [--mongo=mongodb://localhost:27017]
//                               [--chaos-s=25] [--gap-s=75] [--out=results.jsonl]
//
// Each pair runs two simulators at once, each breaking a different service; the second outage starts
// 5-40 s after the first, so both fall inside the 60 s linking window. Every trace id carries its
// simulator's prefix and whether the request carried the injected failure (simulator TRACE_PREFIX).
// Scoring is the offline harness's (evalRootCause.js --overlap): an incident belongs to the outage
// more than half of its sampled traces carried; each OUTAGE is correct when the graph of the most
// downstream incident it opened ranks its own root first. An outage that opened no incident of
// its own counts as wrong.
//
// Start the detector with short dedup/idle settings, as for liveRootCause.js:
//   DEDUP_TTL_SECONDS=5 INCIDENT_IDLE_CLOSE_MS=20000 INCIDENT_IDLE_SWEEP_MS=5000 docker compose up -d detector
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { MongoClient } = require("mongodb");
const { createTopology } = require("../src/topology");

const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")).map(([k, v]) => [k, v ?? true]),
);
const API = args.api || "http://localhost:4000";
const MONGO = args.mongo || "mongodb://localhost:27017";
const PAIRS = Number(args.pairs || 24);
const CHAOS_S = Number(args["chaos-s"] || 25);
const GAP_S = Number(args["gap-s"] || 75);
const definition = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../topology.json"), "utf8"));
const topology = createTopology(definition);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SIM = path.resolve(__dirname, "../../simulator/index.js");

const names = Object.keys(definition.services);
const breakable = names.filter((s) => names.some((o) => definition.services[o].dependsOn.includes(s)));
// every ordered pair of different services, in turn
const orderedPairs = breakable.flatMap((a) => breakable.filter((b) => b !== a).map((b) => [a, b]));

async function getGraph(id) {
  for (let i = 0; i < 6; i++) {
    try {
      const res = await fetch(`${API}/api/incidents/${id}/graph`);
      if (res.status !== 429) return await res.json();
    } catch {
      /* transient connection error: retry */
    }
    await sleep(5000);
  }
  throw new Error("graph API unavailable");
}

function simulator(prefix, root, after) {
  return spawn(process.execPath, [SIM, `--chaos-root=${root}`, `--chaos-after=${after}`, `--chaos-duration=${CHAOS_S}`, "--interval-ms=300"], {
    stdio: "ignore",
    env: { ...process.env, TRACE_PREFIX: prefix },
  });
}

async function run(i, incidents) {
  const [rootA, rootB] = orderedPairs[i % orderedPairs.length];
  const delayS = 5 + ((i * 13) % 36); // 5-40 s, spread over the pairs
  const outages = [
    { root: rootA, prefix: `p${i}A`, afterS: 5 },
    { root: rootB, prefix: `p${i}B`, afterS: 5 + delayS },
  ];
  const start = new Date();
  const sims = outages.map((o) => simulator(o.prefix, o.root, o.afterS));
  await sleep((5 + delayS + CHAOS_S + 8) * 1000);
  for (const s of sims) s.kill();
  await sleep(10000); // links appear a few seconds after incidents open

  const opened = await incidents.find({ createdAt: { $gte: start } }).toArray();
  const originOf = (inc) => {
    const traces = inc.traces?.length ? inc.traces.map((t) => t.traceId) : inc.traceIds || [];
    for (const o of outages) {
      const mine = traces.filter((t) => typeof t === "string" && t.startsWith(`${o.prefix}f-`)).length;
      if (mine * 2 > traces.length) return o.root;
    }
    return null;
  };

  const verdicts = [];
  for (const o of outages) {
    const mine = opened
      .filter((inc) => originOf(inc) === o.root)
      .sort((a, b) => topology.dependenciesOf(b.service).size - topology.dependenciesOf(a.service).size);
    let predicted = null;
    if (mine[0]) {
      const g = await getGraph(mine[0]._id);
      predicted = g.nodes?.length > 1 ? (g.rootCandidates?.[0]?.service ?? null) : mine[0].service;
    }
    verdicts.push({ root: o.root, startS: o.afterS, openedFrom: mine[0]?.service ?? null, predicted, correct: predicted === o.root });
  }
  const result = { pair: i, delayS, incidents: opened.length, verdicts };
  console.log(JSON.stringify(result));
  return result;
}

// Wilson score interval for a proportion
function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

(async () => {
  const mongo = await MongoClient.connect(MONGO);
  const incidents = mongo.db(args.db || "incident-analyzer").collection("incidents");
  const results = [];
  try {
    for (let i = 0; i < PAIRS; i++) {
      const r = await run(i, incidents);
      results.push(r);
      if (args.out) fs.appendFileSync(args.out, JSON.stringify(r) + "\n");
      if (i < PAIRS - 1) await sleep(GAP_S * 1000);
    }
  } finally {
    await mongo.close();
  }
  const all = results.flatMap((r) => r.verdicts);
  const ok = all.filter((v) => v.correct).length;
  const [lo, hi] = wilson(ok, all.length);
  const pct = (x) => `${(100 * x).toFixed(0)}%`;
  console.log(`\noutages whose own graph names their root: ${ok}/${all.length} = ${pct(ok / all.length)} (95% CI ${pct(lo)}-${pct(hi)})`);
  console.log(`outages that opened no incident of their own: ${all.filter((v) => v.openedFrom === null).length}`);
  for (const root of breakable) {
    const mine = all.filter((v) => v.root === root);
    const wrong = mine.filter((v) => !v.correct).map((v) => v.predicted ?? "none");
    console.log(`  ${root.padEnd(18)} ${mine.length - wrong.length}/${mine.length}${wrong.length ? `  wrong: ${wrong.join(", ")}` : ""}`);
  }
})().catch((e) => {
  console.error("failed:", e.message);
  process.exit(1);
});
