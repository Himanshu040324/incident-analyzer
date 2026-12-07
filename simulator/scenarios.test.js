const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { createRng, childSeed } = require("./rng");
const { generateScenario, SCENARIO_TYPES, INCIDENT_TYPES, NOISE_TYPES } = require("./scenarios");
const { createGraph } = require("./flow");

const topology = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../topology.json"), "utf8"));
const graph = createGraph(topology);
const START = Date.parse("2026-01-01T00:00:00Z");

const make = (type, seed = 1) =>
  generateScenario({ id: "s", type, rng: createRng(seed), topology, startMs: START, durationMs: 480_000 });
const errors = (logs) => logs.filter((l) => l.label !== null);
const incidentRows = (logs) => logs.filter((l) => l.label === "incident");

test("rng: same seed, same stream; child seeds differ", () => {
  const a = createRng(5);
  const b = createRng(5);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  assert.notEqual(childSeed(1, 0), childSeed(1, 1));
  assert.notEqual(childSeed(1, 0), childSeed(2, 0));
});

test("every scenario type is deterministic for a seed and differs across seeds", () => {
  for (const type of SCENARIO_TYPES) {
    assert.deepEqual(make(type, 3).logs, make(type, 3).logs, type);
    assert.notDeepEqual(make(type, 3).logs, make(type, 4).logs, type);
  }
});

test("unknown scenario types are rejected", () => {
  assert.throws(() => make("nonsense"), /unknown scenario type/);
});

test("noise-only scenarios never contain an incident label", () => {
  for (const type of NOISE_TYPES) {
    for (const seed of [1, 2, 3, 4, 5]) {
      const { logs } = make(type, seed);
      assert.equal(incidentRows(logs).length, 0, `${type} seed ${seed}`);
      assert.ok(errors(logs).length > 0, `${type} should still contain error rows`);
    }
  }
});

test("incident scenarios contain incident rows AND background noise rows", () => {
  for (const type of INCIDENT_TYPES) {
    for (const seed of [1, 2, 3, 4, 5]) {
      const { logs } = make(type, seed);
      assert.ok(incidentRows(logs).length >= 20, `${type} seed ${seed}: too few incident rows`);
      assert.ok(logs.some((l) => l.label === "noise"), `${type} seed ${seed}: no noise rows`);
    }
  }
});

test("only ERROR/CRITICAL logs are labeled, and only with a valid label", () => {
  for (const type of SCENARIO_TYPES) {
    for (const l of make(type).logs) {
      const isError = l.level === "ERROR" || l.level === "CRITICAL";
      if (isError) assert.ok(l.label === "incident" || l.label === "noise", `${type}: ${l.label}`);
      else assert.equal(l.label, null, `${type}: ${l.level} should be unlabeled`);
    }
  }
});

test("logs are time-ordered, inside the scenario, and carry scenario id and type", () => {
  for (const type of SCENARIO_TYPES) {
    const { logs } = make(type);
    let last = 0;
    for (const l of logs) {
      const t = Date.parse(l.timestamp);
      assert.ok(t >= last, `${type}: out of order`);
      assert.ok(t >= START && t < START + 480_000 + 10_000, `${type}: outside the scenario`);
      assert.equal(l.scenarioId, "s");
      assert.equal(l.scenarioType, type);
      last = t;
    }
  }
});

test("outage_cascade: incident rows come only from the broken service and the services that call it", () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const { scenario, logs } = make("outage_cascade", seed);
    const root = scenario.event.root;
    const allowed = new Set([root, ...graph.services.filter((s) => graph.reaches(s, root))]);
    const services = new Set(incidentRows(logs).map((l) => l.service));
    assert.ok(services.has(root), `seed ${seed}: the broken service has incident rows`);
    for (const s of services) assert.ok(allowed.has(s), `seed ${seed}: ${s} cannot be affected by ${root}`);

    // incident rows only while the failure is active
    for (const l of incidentRows(logs)) {
      const offset = Date.parse(l.timestamp) - START;
      assert.ok(offset >= scenario.event.fromMs && offset < scenario.event.toMs + 5000, `seed ${seed}: incident row outside the failure window`);
    }
  }
});

test("a cascade error is only an incident if the error it cascades from was one", () => {
  for (const seed of [1, 2, 3]) {
    const { logs } = make("incident_amid_noise", seed);
    const byTrace = new Map();
    for (const l of logs) byTrace.set(l.traceId, [...(byTrace.get(l.traceId) ?? []), l]);

    for (const trace of byTrace.values()) {
      trace.forEach((l, i) => {
        const m = /^Upstream (\S+) failed$/.exec(l.message);
        if (!m || l.label !== "incident") return;
        const callee = trace.slice(0, i).reverse().find((x) => x.service === m[1] && x.level === "ERROR");
        assert.ok(callee, "cascade without a callee error");
        assert.equal(callee.label, "incident", "an incident cascade from a noise error");
      });
    }
  }
});

test("single_service_failure: exactly one service has incident rows", () => {
  for (const seed of [1, 2, 3, 4]) {
    const { scenario, logs } = make("single_service_failure", seed);
    const services = new Set(incidentRows(logs).map((l) => l.service));
    assert.deepEqual([...services], [scenario.event.service], `seed ${seed}`);
  }
});

test("slow_burn: the error rate climbs", () => {
  let climbing = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const { scenario, logs } = make("slow_burn", seed);
    const mid = (scenario.event.fromMs + scenario.event.toMs) / 2;
    const rows = incidentRows(logs).map((l) => Date.parse(l.timestamp) - START);
    if (rows.filter((t) => t >= mid).length > 2 * rows.filter((t) => t < mid).length) climbing++;
  }
  assert.ok(climbing >= 7, `second half should carry far more errors (${climbing}/8)`);
});

test("self_resolving_burst is short and deploy_spike decays", () => {
  for (const seed of [1, 2, 3]) {
    const burst = make("self_resolving_burst", seed);
    assert.ok(burst.scenario.event.toMs - burst.scenario.event.fromMs <= 25_000);

    const spike = make("deploy_spike", seed);
    const { fromMs, toMs } = spike.scenario.event;
    const rows = errors(spike.logs).filter((l) => l.service === spike.scenario.event.service).map((l) => Date.parse(l.timestamp) - START);
    const mid = (fromMs + toMs) / 2;
    assert.ok(rows.filter((t) => t >= fromMs && t < mid).length >= rows.filter((t) => t >= mid && t < toMs).length);
  }
});

test("noisy_service errors span the whole scenario", () => {
  const { scenario, logs } = make("noisy_service", 2);
  const times = errors(logs).filter((l) => l.service === scenario.event.service).map((l) => Date.parse(l.timestamp) - START);
  assert.ok(Math.min(...times) < 60_000 && Math.max(...times) > 400_000);
});
