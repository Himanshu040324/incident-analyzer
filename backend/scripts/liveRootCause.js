// Live root-cause accuracy check against the RUNNING stack (Kafka -> detector -> Mongo -> API).
//
//   node scripts/liveRootCause.js [--runs=8] [--api=http://localhost:4000] [--chaos-s=25] [--gap-s=75]
//
// Same scoring as evalRootCause.js (the incident of the most downstream involved service is the
// one a person is paged for; correct = the top-ranked candidate of its graph is the service the
// simulator broke), but the logs go through the real pipeline with real clocks.
//
// It needs the detector to forget between runs, so start it with short dedup/idle settings, e.g.
//   DEDUP_TTL_SECONDS=5 INCIDENT_IDLE_CLOSE_MS=20000 INCIDENT_IDLE_SWEEP_MS=5000
// (docs/root-cause.md has the compose override used for the published numbers.)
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

(async () => {
  const pool = breakable;
  const results = [];
  for (let i = 0; i < RUNS; i++) {
    results.push(await run(i, pool[i % pool.length]));
    if (i < RUNS - 1) await sleep(GAP_S * 1000);
  }
  const linked = results.filter((r) => r.predicted !== null);
  console.log(`\ncorrect top-1: ${results.filter((r) => r.correct).length}/${RUNS}; runs with a linked graph: ${linked.length}/${RUNS}`);
})().catch((e) => {
  console.error("failed:", e.message);
  process.exit(1);
});
