// Offline accuracy check for root-cause ranking.
//
//   node scripts/evalRootCause.js [--runs=50] [--seed=1] [--verbose] [--overlap]
//
// --overlap (open item 31): two outages per run, of two different services, the second starting
// 5-40 s after the first, each in its own request stream (as two simulator processes would be live).
// Every trace is tagged with the outage it belongs to. Each OUTAGE is scored: the graph of the most
// downstream incident that outage opened must rank its own root first.
//
// Each run breaks one service in a simulated system (virtual time, seeded RNG), then
// pushes the resulting logs through the REAL detector window counter, fingerprinting,
// causal linker and ranker, with in-memory stores instead of Kafka/ES/Mongo. The
// simulator's own planner decides which services fail, so the ground truth is the
// service it broke. A run is correct when the top-ranked candidate in the graph the
// dashboard would show is that service.
//
// What this measures: the linking + ranking algorithm on simulator traffic.
// What it does not: Kafka/ES delivery, clock skew, real-world noise. See docs/root-cause.md.
const fs = require("fs");
const path = require("path");
const { createTopology } = require("../src/topology");
const { createWindowCounter, createMemoryWindowStore, buildAlert } = require("../src/windowCounter");
const { buildFingerprint } = require("../src/fingerprint");
const { createCausalLinker } = require("../src/causalCore");
const { buildIncidentGraph } = require("../src/rootCause");
const { createGraph, planRequest } = require("../../simulator/flow");
const { SERVICES } = require("../../simulator/schema");

const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")).map(([k, v]) => [k, v ?? true]),
);
const RUNS = Number(args.runs || 50);
const SEED = Number(args.seed || 1);
const OVERLAP = Boolean(args.overlap);

const definition = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../topology.json"), "utf8"));
const topology = createTopology(definition);
const simGraph = createGraph(definition);

const CONFIG = { traceWindowMs: 30000, incidentWindowMs: 60000 }; // same defaults as config/env.js
const DETECTOR = { windowMs: 60000, threshold: 5 };

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One run: returns { root, incidents, verdicts[] }
async function simulate(runIndex) {
  const rng = mulberry32(SEED * 1000 + runIndex);
  const int = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // services other services call: breaking a leaf nobody calls has no cascade to explain
  const breakable = simGraph.services.filter((s) => simGraph.services.some((o) => simGraph.deps[o].includes(s)));
  const root = pick(breakable);
  const intervalMs = int(150, 600);
  const baselineMs = 30000;
  const chaosMs = int(20, 45) * 1000;
  const tailMs = 10000;

  // outages: { root, start, end, stream }. In overlap mode a second one, another service, 5-40 s later.
  const outages = [{ root, start: baselineMs, end: baselineMs + chaosMs, stream: "A" }];
  if (OVERLAP) {
    const second = pick(breakable.filter((s) => s !== root));
    const start = baselineMs + int(5, 40) * 1000;
    outages.push({ root: second, start, end: start + int(20, 45) * 1000, stream: "B" });
  }
  const totalMs = Math.max(...outages.map((o) => o.end)) + tailMs;

  // 1. generate logs in virtual time; one request stream per outage
  const logs = [];
  const traceOutage = new Map(); // traceId -> root of the outage whose failure this trace carries
  let seq = 0;
  for (const outage of outages) {
    const streamInterval = outage.stream === "A" ? intervalMs : int(150, 600);
    for (let t = 0; t < totalMs; t += streamInterval) {
      const chaos = t >= outage.start && t < outage.end ? { root: outage.root } : null;
      const traceId = `r${runIndex}-${outage.stream}${seq++}`;
      let at = t;
      for (const step of planRequest(simGraph, rng, chaos)) {
        const pool = SERVICES[step.service];
        const message = step.cascadeFrom
          ? `Upstream ${step.cascadeFrom} failed`
          : step.level === "ERROR"
            ? pick(pool.errors)
            : step.level === "WARN"
              ? pick(pool.warns)
              : pick(pool.infos);
        if (chaos && step.level === "ERROR" && (step.service === chaos.root || step.cascadeFrom)) traceOutage.set(traceId, chaos.root);
        logs.push({ service: step.service, level: step.level, message, traceId, time: at });
        at += int(150, 450);
      }
    }
  }
  logs.sort((a, b) => a.time - b.time);

  // 2. detector -> incidents (fingerprint dedup like the real pipeline)
  const epoch = Date.parse("2026-06-01T00:00:00Z");
  const iso = (ms) => new Date(epoch + ms).toISOString();
  let now = 0;
  const counter = createWindowCounter({
    store: createMemoryWindowStore(),
    windowMs: DETECTOR.windowMs,
    threshold: DETECTOR.threshold,
    now: () => epoch + now, // same clock as the timestamps below (the window runs on event time)
  });

  const incidents = [];
  const byFingerprint = new Map();
  let n = 0;
  for (const log of logs) {
    if (log.level !== "ERROR") continue;
    now = log.time;
    const { entries, exceeded } = await counter.record(log.service, {
      id: `0-${n++}`,
      message: log.message,
      traceId: log.traceId,
      level: log.level,
      timestamp: iso(log.time),
    });
    if (!exceeded) continue;

    const alert = buildAlert(log.service, log, entries, iso(log.time));
    const fingerprint = buildFingerprint(alert);
    const open = byFingerprint.get(fingerprint);
    if (open) {
      open.count += 1;
      open.lastSeenAt = new Date(alert.timestamp);
      continue;
    }
    const firstSeenAt = new Date(alert.timestamp);
    const incident = {
      _id: `i${incidents.length}`,
      fingerprint,
      service: alert.service,
      errorType: alert.errorType,
      firstSeenAt,
      lastSeenAt: firstSeenAt,
      count: alert.count,
      traceIds: alert.traceIds,
      traces: alert.traces,
      severity: alert.severity,
      status: "open",
    };
    incidents.push(incident);
    byFingerprint.set(fingerprint, incident);
  }

  // 3. real linker over in-memory "Elasticsearch" and "Mongo"
  const errorLogs = logs.filter((l) => l.level === "ERROR" || l.level === "CRITICAL");
  const storedLinks = [];
  const linker = createCausalLinker({
    topology,
    config: CONFIG,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    searchTraceErrors: async (traceId, { from, to }) =>
      errorLogs
        .filter((l) => l.traceId === traceId && epoch + l.time >= from && epoch + l.time < to)
        .sort((a, b) => a.time - b.time)
        .map((l) => ({ service: l.service, timestamp: iso(l.time) })),
    findIncidents: async ({ services, from, to, excludeId }) =>
      incidents.filter(
        (i) =>
          services.includes(i.service) &&
          i._id !== excludeId &&
          i.firstSeenAt.getTime() <= to &&
          i.lastSeenAt.getTime() >= from,
      ),
    links: {
      listByTarget: async (id) => storedLinks.filter((l) => l.targetIncidentId === id),
      deleteMany: async (ids) => {
        for (const id of ids) storedLinks.splice(storedLinks.indexOf(storedLinks.find((l) => l._id === id)), 1);
      },
      upsert: async (link) => {
        const hit = storedLinks.find(
          (l) =>
            l.sourceIncidentId === link.sourceIncidentId &&
            l.targetIncidentId === link.targetIncidentId &&
            l.traceId === link.traceId,
        );
        if (hit) hit.delayMs = link.delayMs;
        else storedLinks.push({ _id: `l${storedLinks.length}-${Math.random()}`, ...link });
      },
    },
  });
  for (const incident of incidents) await linker.linkIncident(incident);

  // 4. what the dashboard would show for every incident that has links
  const loadLinks = async (id) => storedLinks.filter((l) => l.sourceIncidentId === id || l.targetIncidentId === id);
  const loadIncidents = async (ids) => incidents.filter((i) => ids.includes(i._id));

  const verdicts = [];
  for (const incident of incidents) {
    if (!storedLinks.some((l) => l.sourceIncidentId === incident._id || l.targetIncidentId === incident._id)) continue;
    const graph = await buildIncidentGraph({ startId: incident._id, loadLinks, loadIncidents, topology });
    const top = graph.rootCandidates[0];
    if (args.debug && Number(args.debug) === runIndex && incident.service === "api-gateway")
      console.log(" graph from", incident._id, graph.rootCandidates.map((c) => `${c.incidentId}:${c.service} s=${c.score} cov=${c.signals.coverage} d=${c.signals.depth} e=${c.signals.earliest}`));
    verdicts.push({
      opened: incident.service,
      predicted: top?.service ?? null,
      confidence: top?.confidence ?? 0,
      correct: top?.service === root,
      baselineCorrect: graph.nodes[0]?.service === root, // naive: whichever incident opened first
    });
  }
  if (args.debug && Number(args.debug) === runIndex) {
    console.log("DEBUG root", root, "intervalMs", intervalMs);
    for (const i of incidents) console.log(" incident", i._id, i.service, `${(i.firstSeenAt - epoch) / 1000}s..${(i.lastSeenAt - epoch) / 1000}s`, i.errorType);
    for (const l of storedLinks) console.log(" link", l.sourceIncidentId, "->", l.targetIncidentId, l.traceId);
  }
  if (!OVERLAP) return { root, incidents: incidents.map((i) => i.service), verdicts };

  // overlap: score each outage on the graph of the most downstream incident it caused.
  // An incident belongs to the outage most of its sampled traces carry (none: background noise).
  const originOf = (incident) => {
    const votes = {};
    for (const t of incident.traces) {
      const o = traceOutage.get(t.traceId);
      if (o) votes[o] = (votes[o] || 0) + 1;
    }
    const best = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
    return best && best[1] * 2 > incident.traces.length ? best[0] : null;
  };
  const outageVerdicts = [];
  for (const o of outages) {
    const mine = incidents
      .filter((i) => originOf(i) === o.root)
      .sort((a, b) => topology.dependenciesOf(b.service).size - topology.dependenciesOf(a.service).size);
    let predicted = null;
    let opened = mine[0]?.service ?? null;
    if (mine[0]) {
      const graph = await buildIncidentGraph({ startId: mine[0]._id, loadLinks, loadIncidents, topology });
      predicted = graph.nodes.length > 1 ? (graph.rootCandidates[0]?.service ?? null) : mine[0].service;
      if (args.debug && Number(args.debug) === runIndex)
        console.log(` outage ${o.root} @${o.start / 1000}s: graph from ${mine[0]._id} (${opened}):`, graph.rootCandidates.map((c) => `${c.incidentId}:${c.service} s=${c.score}`).join(" "));
    }
    outageVerdicts.push({ root: o.root, startS: o.start / 1000, opened, predicted, correct: predicted === o.root });
  }
  if (args.debug && Number(args.debug) === runIndex)
    for (const i of incidents) console.log(" origin", i._id, i.service, originOf(i));
  return { root, incidents: incidents.map((i) => i.service), verdicts, outageVerdicts };
}

(async () => {
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await simulate(i));

  if (OVERLAP) {
    const all = runs.flatMap((r) => r.outageVerdicts);
    const ok = all.filter((v) => v.correct).length;
    const noIncident = all.filter((v) => v.opened === null).length;
    console.log(`Overlapping outages, ${RUNS} runs x 2 outages (seed ${SEED})`);
    console.log(`  outage's own graph names its root: ${ok}/${all.length}  (${((100 * ok) / all.length).toFixed(1)}%)`);
    console.log(`  outages that opened no incident of their own: ${noIncident}`);
    const byRoot = {};
    for (const v of all) {
      byRoot[v.root] ??= [0, 0];
      byRoot[v.root][1]++;
      if (v.correct) byRoot[v.root][0]++;
    }
    for (const [r, [c, n]] of Object.entries(byRoot)) console.log(`    ${r.padEnd(18)} ${c}/${n}`);
    if (args.verbose)
      runs.forEach((r, i) =>
        r.outageVerdicts.forEach((v) => !v.correct && console.log(`    run ${i}: ${v.root} @${v.startS}s -> predicted ${v.predicted} (graph from ${v.opened})`)),
      );
    return;
  }

  // Per run: the verdict a user gets opening the incident of the most downstream
  // service involved (the one they are most likely paged for).
  const depthRank = (s) => topology.dependenciesOf(s).size;
  let correct = 0;
  let noGraph = 0;
  let wrong = 0;
  const wrongCases = [];
  const byRoot = {};
  let baselineCorrect = 0;
  let perIncidentTotal = 0;
  let perIncidentCorrect = 0;

  runs.forEach((run, i) => {
    byRoot[run.root] ??= { runs: 0, correct: 0 };
    byRoot[run.root].runs++;

    for (const v of run.verdicts) {
      perIncidentTotal++;
      if (v.correct) perIncidentCorrect++;
    }

    const paged = [...run.verdicts].sort((a, b) => depthRank(b.opened) - depthRank(a.opened))[0];
    if (paged?.baselineCorrect) baselineCorrect++;
    if (!paged) {
      noGraph++;
      wrongCases.push(`run ${i}: root=${run.root}, no linked incidents (incidents: ${run.incidents.join(", ") || "none"})`);
    } else if (paged.correct) {
      correct++;
      byRoot[run.root].correct++;
    } else {
      wrong++;
      wrongCases.push(`run ${i}: root=${run.root}, predicted=${paged.predicted}, opened from ${paged.opened}`);
    }
  });

  const pct = (a, b) => (b === 0 ? "n/a" : `${((100 * a) / b).toFixed(1)}%`);
  console.log(`Root-cause accuracy over ${RUNS} simulated chaos runs (seed ${SEED})`);
  console.log(`  correct top-1:        ${correct}/${RUNS}  (${pct(correct, RUNS)})`);
  console.log(`  baseline (earliest incident wins): ${baselineCorrect}/${RUNS}  (${pct(baselineCorrect, RUNS)})`);
  console.log(`  wrong service:        ${wrong}`);
  console.log(`  no linked incidents:  ${noGraph}`);
  console.log(`  every linked incident, graph opened from it: ${perIncidentCorrect}/${perIncidentTotal} (${pct(perIncidentCorrect, perIncidentTotal)})`);
  console.log("  by injected root:");
  for (const [root, r] of Object.entries(byRoot)) console.log(`    ${root.padEnd(18)} ${r.correct}/${r.runs}`);
  if (wrongCases.length && (args.verbose || wrongCases.length <= 10)) {
    console.log("  misses:");
    for (const c of wrongCases) console.log(`    ${c}`);
  }
  process.exitCode = 0;
})();
