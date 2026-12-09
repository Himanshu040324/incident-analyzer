// Live root-cause accuracy check against the RUNNING stack (Kafka -> detector -> Mongo -> API).
//
//   node scripts/liveRootCause.js [--runs=8] [--api=http://localhost:4000] [--chaos-s=25] [--gap-s=75] [--out=results.jsonl]
//
// Same scoring as evalRootCause.js (the incident of the most downstream involved service is the
// one a person is paged for; correct = the top-ranked candidate of its graph is the service the
// simulator broke), but the logs go through the real pipeline with real clocks.
//
// It needs the detector to forget between runs, so start it with short dedup/idle settings, e.g.
//   DEDUP_TTL_SECONDS=5 INCIDENT_IDLE_CLOSE_MS=20000 INCIDENT_IDLE_SWEEP_MS=5000
//   DEDUP_TTL_SECONDS=5 INCIDENT_IDLE_CLOSE_MS=20000 INCIDENT_IDLE_SWEEP_MS=5000 docker compose up -d detector
// --out appends one JSON line per run as it finishes, so a long run that dies keeps its data.
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { createTopology } = require("../src/topology");

const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")).map(([k, v]) => [k, v ?? true]),
);
const API = args.api || "http://localhost:4000";
const RUNS = Number(args.runs || 8);
const CHAOS_S = Number(args["chaos-s"] || 25);
const GAP_S = Number(args["gap-s"] || 75); // quiet time between runs, longer than the 60 s incident-linking window
const definition = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../topology.json"), "utf8"));
const topology = createTopology(definition);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (p) => {
  for (let i = 0; i < 6; i++) {
    try {
      const res = await fetch(API + p);
      if (res.status !== 429) return await res.json();
    } catch {
      /* transient connection error: retry */
    }
    await sleep(5000);
  }
  throw new Error("rate limited");
};

// services that others depend on (the simulator's own rule for what it may break)
const names = Object.keys(definition.services);
const breakable = names.filter((s) => names.some((o) => definition.services[o].dependsOn.includes(s)));

async function run(i, root) {
  const start = new Date();
  const child = spawn(process.execPath, [path.resolve(__dirname, "../../simulator/index.js"), `--chaos-root=${root}`, "--chaos-after=5", `--chaos-duration=${CHAOS_S}`, "--interval-ms=300"], { stdio: "ignore" });
  await sleep((5 + CHAOS_S + 8) * 1000);
  child.kill();
  await sleep(10000); // links appear a few seconds after incidents open
  const incidents = (await get("/api/incidents?status=all&limit=200")).filter((x) => new Date(x.createdAt) >= start);
  const verdicts = [];
  for (const inc of incidents) {
    const g = await get(`/api/incidents/${inc._id}/graph`);
    if (!g.nodes || g.nodes.length < 2) continue;
    verdicts.push({ opened: inc.service, predicted: g.rootCandidates?.[0]?.service ?? null, confidence: g.rootCandidates?.[0]?.confidence ?? 0 });
  }
  const paged = [...verdicts].sort((a, b) => topology.dependenciesOf(b.opened).size - topology.dependenciesOf(a.opened).size)[0];
  const result = { run: i, root, incidents: incidents.map((x) => x.service), predicted: paged?.predicted ?? null, openedFrom: paged?.opened ?? null, correct: paged?.predicted === root };
  console.log(JSON.stringify(result));
  return result;
}

// Wilson score interval for a proportion: honest for small n and for results near 0 or 1
function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

(async () => {
  const pool = breakable;
  const results = [];
  for (let i = 0; i < RUNS; i++) {
    const r = await run(i, pool[i % pool.length]);
    results.push(r);
    if (args.out) fs.appendFileSync(args.out, JSON.stringify(r) + "\n");
    if (i < RUNS - 1) await sleep(GAP_S * 1000);
  }
  const pct = (x) => `${(100 * x).toFixed(0)}%`;
  const correct = results.filter((r) => r.correct).length;
  const [lo, hi] = wilson(correct, RUNS);
  const linked = results.filter((r) => r.predicted !== null);
  console.log(`\ncorrect top-1: ${correct}/${RUNS} = ${pct(correct / RUNS)} (95% CI ${pct(lo)}-${pct(hi)}); runs with a linked graph: ${linked.length}/${RUNS}`);
  for (const root of pool) {
    const mine = results.filter((r) => r.root === root);
    const wrong = mine.filter((r) => !r.correct).map((r) => r.predicted ?? "no graph");
    console.log(`  ${root.padEnd(18)} ${mine.length - wrong.length}/${mine.length}${wrong.length ? `  wrong: ${wrong.join(", ")}` : ""}`);
  }
})().catch((e) => {
  console.error("failed:", e.message);
  process.exit(1);
});
