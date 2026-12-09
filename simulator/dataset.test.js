const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { generateDataset, assignSplits, planScenarios, totals, SPLITS } = require("./dataset");
const { SCENARIO_TYPES } = require("./scenarios");
const { createRng } = require("./rng");

const topology = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../topology.json"), "utf8"));

function build(seed, perType = 5) {
  const logsByScenario = new Map();
  const scenarios = generateDataset({ seed, perType, topology, onScenario: (e, logs) => logsByScenario.set(e.id, logs) });
  return { scenarios, logsByScenario };
}

test("planScenarios: perType of each type, unique ids", () => {
  const plan = planScenarios({ seed: 1, perType: 4 });
  assert.equal(plan.length, 4 * SCENARIO_TYPES.length);
  assert.equal(new Set(plan.map((p) => p.id)).size, plan.length);
  for (const type of SCENARIO_TYPES) assert.equal(plan.filter((p) => p.type === type).length, 4);
});

test("assignSplits: every scenario in exactly one split; every split sees every type", () => {
  const plan = planScenarios({ seed: 1, perType: 10 });
  const split = assignSplits(plan, createRng(1));
  assert.equal(split.size, plan.length);
  for (const type of SCENARIO_TYPES) {
    for (const name of SPLITS) {
      assert.ok(plan.some((p) => p.type === type && split.get(p.id) === name), `${type} missing from ${name}`);
    }
  }
  const counts = { train: 0, val: 0, test: 0 };
  for (const name of split.values()) counts[name]++;
  assert.deepEqual(counts, { train: 6 * 8, val: 2 * 8, test: 2 * 8 });
});

test("the split is by scenario: no scenario, trace or log appears in two splits", () => {
  const { scenarios, logsByScenario } = build(1);
  const idsBySplit = Object.fromEntries(SPLITS.map((s) => [s, new Set()]));
  const tracesBySplit = Object.fromEntries(SPLITS.map((s) => [s, new Set()]));

  for (const s of scenarios) {
    idsBySplit[s.split].add(s.id);
    for (const l of logsByScenario.get(s.id)) tracesBySplit[s.split].add(l.traceId);
  }
  for (const a of SPLITS) {
    for (const b of SPLITS) {
      if (a >= b) continue;
      for (const id of idsBySplit[a]) assert.ok(!idsBySplit[b].has(id));
      for (const t of tracesBySplit[a]) assert.ok(!tracesBySplit[b].has(t), `trace ${t} in ${a} and ${b}`);
    }
  }
});

test("scenarios do not overlap in time", () => {
  const { logsByScenario } = build(1, 3);
  const ranges = [...logsByScenario.values()].map((logs) => [Date.parse(logs[0].timestamp), Date.parse(logs.at(-1).timestamp)]);
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++) assert.ok(ranges[i][0] > ranges[i - 1][1]);
});

test("manifest numbers match the logs, and totals add up", () => {
  const { scenarios, logsByScenario } = build(2, 3);
  for (const s of scenarios) {
    const logs = logsByScenario.get(s.id);
    assert.equal(s.logs, logs.length);
    assert.equal(s.incidentRows, logs.filter((l) => l.label === "incident").length);
    assert.equal(s.noiseRows, logs.filter((l) => l.label === "noise").length);
    assert.equal(s.errorRows, s.incidentRows + s.noiseRows);
  }
  const t = totals(scenarios);
  assert.equal(t.all.logs, t.train.logs + t.val.logs + t.test.logs);
  assert.equal(t.all.scenarios, scenarios.length);
});

test("the same seed gives the same dataset; a different seed does not", () => {
  const a = build(7, 3);
  const b = build(7, 3);
  const c = build(8, 3);
  assert.deepEqual(a.scenarios, b.scenarios);
  assert.deepEqual([...a.logsByScenario.values()], [...b.logsByScenario.values()]);
  assert.notDeepEqual(a.scenarios, c.scenarios);
});

test("incident-type scenarios have incident rows, noise-type ones never do", () => {
  for (const s of build(3, 3).scenarios) {
    if (s.isIncidentType) assert.ok(s.incidentRows > 0, s.type);
    else assert.equal(s.incidentRows, 0, s.type);
  }
});

test("CLI writes the three splits and a manifest, with labels only in the files", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ia-dataset-"));
  try {
    execFileSync(process.execPath, [path.join(__dirname, "dataset.js"), "--per-type=3", `--out=${out}`], { stdio: "pipe" });
    const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
    assert.equal(manifest.scenarios.length, 3 * SCENARIO_TYPES.length);

    let lines = 0;
    for (const split of SPLITS) {
      const rows = fs.readFileSync(path.join(out, `${split}.jsonl`), "utf8").trim().split("\n").map(JSON.parse);
      lines += rows.length;
      for (const r of rows) assert.equal(manifest.scenarios.find((s) => s.id === r.scenarioId).split, split);
    }
    assert.equal(lines, manifest.totals.all.logs);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("CLI refuses settings that would break the split", () => {
  assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, "dataset.js"), "--per-type=2", "--out=" + os.tmpdir()], { stdio: "pipe" }));
  assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, "dataset.js"), "--duration-s=100", "--out=" + os.tmpdir()], { stdio: "pipe" }));
});

test("CLI: --interval-ms and --cold-start-share reach the manifest; bad values are refused", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ds-v2-"));
  try {
    execFileSync(process.execPath, [path.join(__dirname, "dataset.js"), "--per-type=3", "--interval-ms=50-200", "--cold-start-share=0.5", "--noise-scale=0-0.5", "--message-variety", "--out=" + out], { stdio: "pipe" });
    const m = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
    assert.deepEqual(m.intervalRange, [50, 200]);
    assert.equal(m.coldStartShare, 0.5);
    assert.deepEqual(m.noiseScaleRange, [0, 0.5]);
    assert.equal(m.messageVariety, true);
    assert.ok(m.scenarios.every((s) => s.noiseScale >= 0 && s.noiseScale <= 0.5));
    assert.ok(m.scenarios.every((s) => s.intervalMs >= 50 && s.intervalMs <= 200));
    assert.ok(m.scenarios.some((s) => s.coldStart) && m.scenarios.some((s) => !s.coldStart));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
  for (const bad of ["--interval-ms=800-50", "--interval-ms=abc", "--cold-start-share=2", "--noise-scale=1-0"]) {
    assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, "dataset.js"), "--per-type=3", bad, "--out=" + os.tmpdir()], { stdio: "pipe" }), bad);
  }
});
