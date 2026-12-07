// Generates the labeled dataset for the incident classifier.
//
//   node dataset.js [--seed=1] [--per-type=24] [--duration-s=480] [--out=../ml/data]
//
// Writes train.jsonl, val.jsonl, test.jsonl and manifest.json. One JSON log per line, every
// level included (the classifier's features need WARN/INFO context too); only ERROR and
// CRITICAL lines carry a label. The split is BY SCENARIO: all logs of a scenario land in the
// same file, because neighbouring logs of one scenario are near-duplicates and a row-level
// split would leak them across train and test.
const fs = require("fs");
const path = require("path");
const { createRng, childSeed } = require("./rng");
const { generateScenario, SCENARIO_TYPES, INCIDENT_TYPES } = require("./scenarios");

const SPLITS = ["train", "val", "test"];
const SPLIT_SHARE = { train: 0.6, val: 0.2, test: 0.2 };
const EPOCH_MS = Date.parse("2026-01-01T00:00:00Z");
const SCENARIO_SPACING_MS = 60 * 60 * 1000; // scenarios never overlap in time

// Assign whole scenarios to splits, stratified by type so every split sees every type.
//   returns Map(scenarioId -> split)
function assignSplits(scenarios, rng) {
  const byType = new Map();
  for (const s of scenarios) byType.set(s.type, [...(byType.get(s.type) ?? []), s.id]);

  const split = new Map();
  for (const ids of byType.values()) {
    const shuffled = rng.shuffle(ids);
    // at least one per split when there are enough scenarios
    const nTest = Math.max(Math.round(shuffled.length * SPLIT_SHARE.test), shuffled.length >= 3 ? 1 : 0);
    const nVal = Math.max(Math.round(shuffled.length * SPLIT_SHARE.val), shuffled.length >= 3 ? 1 : 0);
    shuffled.forEach((id, i) => {
      split.set(id, i < nTest ? "test" : i < nTest + nVal ? "val" : "train");
    });
  }
  return split;
}

// The scenarios to generate: perType of each type, in an order that does not leak the type.
function planScenarios({ seed, perType }) {
  const plan = [];
  for (const type of SCENARIO_TYPES) for (let i = 0; i < perType; i++) plan.push({ type, n: i });
  const order = createRng(childSeed(seed, 9999)).shuffle(plan);
  return order.map((p, index) => ({ id: `s${String(index).padStart(4, "0")}`, type: p.type, index }));
}

function summarise(logs) {
  const s = { logs: logs.length, errorRows: 0, incidentRows: 0, noiseRows: 0 };
  for (const l of logs) {
    if (l.label === null) continue;
    s.errorRows++;
    if (l.label === "incident") s.incidentRows++;
    else s.noiseRows++;
  }
  return s;
}

function generateDataset({ seed = 1, perType = 24, durationMs = 480_000, topology, onScenario }) {
  const plan = planScenarios({ seed, perType });
  const split = assignSplits(plan, createRng(childSeed(seed, 424242)));
  const manifestScenarios = [];

  for (const p of plan) {
    const { scenario, logs } = generateScenario({
      id: p.id,
      type: p.type,
      rng: createRng(childSeed(seed, p.index)),
      topology,
      startMs: EPOCH_MS + p.index * SCENARIO_SPACING_MS,
      durationMs,
    });
    const entry = {
      id: scenario.id,
      type: scenario.type,
      isIncidentType: INCIDENT_TYPES.includes(scenario.type),
      split: split.get(scenario.id),
      event: scenario.event,
      ...summarise(logs),
    };
    manifestScenarios.push(entry);
    onScenario?.(entry, logs);
  }
  return manifestScenarios;
}

function totals(scenarios) {
  const t = {};
  for (const split of [...SPLITS, "all"]) {
    t[split] = { scenarios: 0, logs: 0, errorRows: 0, incidentRows: 0, noiseRows: 0 };
  }
  for (const s of scenarios) {
    for (const key of [s.split, "all"]) {
      t[key].scenarios++;
      for (const f of ["logs", "errorRows", "incidentRows", "noiseRows"]) t[key][f] += s[f];
    }
  }
  return t;
}

function main() {
  const args = Object.fromEntries(
    process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")).map(([k, v]) => [k, v ?? true]),
  );
  const seed = Number(args.seed || 1);
  const perType = Number(args["per-type"] || 24);
  const durationMs = Number(args["duration-s"] || 480) * 1000;
  if (!(perType >= 3)) throw new Error("--per-type must be at least 3 so every split gets every scenario type");
  if (!(durationMs >= 420_000)) throw new Error("--duration-s must be at least 420 (warm-up, the longest event, and a tail)");
  const outDir = path.resolve(args.out || path.join(__dirname, "../ml/data"));
  const topology = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../topology.json"), "utf8"));

  fs.mkdirSync(outDir, { recursive: true });
  const fds = Object.fromEntries(SPLITS.map((s) => [s, fs.openSync(path.join(outDir, `${s}.jsonl`), "w")]));

  const started = Date.now();
  const scenarios = generateDataset({
    seed,
    perType,
    durationMs,
    topology,
    onScenario: (entry, logs) => fs.writeSync(fds[entry.split], logs.map((l) => JSON.stringify(l)).join("\n") + "\n"),
  });
  for (const fd of Object.values(fds)) fs.closeSync(fd);

  const manifest = {
    generatedBy: "simulator/dataset.js",
    seed,
    perType,
    durationMs,
    note: "Synthetic labels from the simulator. Split by scenario. Only ERROR/CRITICAL rows are labeled.",
    totals: totals(scenarios),
    scenarios,
  };
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  const t = manifest.totals;
  console.log(`Wrote ${outDir} in ${((Date.now() - started) / 1000).toFixed(1)}s (seed ${seed})`);
  for (const k of [...SPLITS, "all"]) {
    const x = t[k];
    const pct = x.errorRows ? ((100 * x.incidentRows) / x.errorRows).toFixed(1) : "0";
    console.log(
      `  ${k.padEnd(5)} ${String(x.scenarios).padStart(3)} scenarios  ${String(x.logs).padStart(8)} logs  ` +
        `${String(x.errorRows).padStart(6)} labeled rows  (${pct}% incident)`,
    );
  }
}

if (require.main === module) main();

module.exports = { generateDataset, assignSplits, planScenarios, totals, SPLITS, EPOCH_MS };
