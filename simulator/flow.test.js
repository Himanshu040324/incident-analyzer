const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { createGraph, planRequest } = require("./flow");

const topology = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../topology.json"), "utf8"));
const graph = createGraph(topology);

// Deterministic pseudo-random numbers (mulberry32) so failures are reproducible.
function seeded(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(seeded(i + 1)));

test("every plan is a valid call chain, listed callee first", () => {
  for (const plan of many(500, (rng) => planRequest(graph, rng))) {
    const topDown = [...plan].reverse();
    for (let i = 0; i < topDown.length - 1; i++) {
      assert.ok(graph.deps[topDown[i].service].includes(topDown[i + 1].service), "each service must call the next");
    }
  }
});

test("a cascade error always names a callee that failed just before it in the plan", () => {
  for (const plan of many(500, (rng) => planRequest(graph, rng, { root: "payment-service" }))) {
    plan.forEach((step, i) => {
      if (step.cascadeFrom) {
        assert.equal(step.level, "ERROR");
        assert.equal(plan[i - 1].service, step.cascadeFrom);
        assert.equal(plan[i - 1].level, "ERROR");
        assert.ok(graph.deps[step.service].includes(step.cascadeFrom));
      }
    });
  }
});

test("during chaos every request reaches the broken service", () => {
  for (const root of graph.services) {
    for (const plan of many(200, (rng) => planRequest(graph, rng, { root }))) {
      assert.ok(plan.some((s) => s.service === root), `${root} missing from ${plan.map((s) => s.service)}`);
    }
  }
});

test("during chaos the root fails most of the time and is never itself a cascade", () => {
  let hits = 0, errors = 0;
  for (const plan of many(2000, (rng) => planRequest(graph, rng, { root: "payment-service" }))) {
    const step = plan.find((s) => s.service === "payment-service");
    hits++;
    if (step.level === "ERROR") errors++;
    assert.equal(step.cascadeFrom, null);
  }
  assert.ok(errors / hits > 0.75 && errors / hits < 0.95, `root error rate ${errors / hits}`);
});

test("services that do not depend on the broken one are not made to fail by it", () => {
  // auth-service has no dependencies, so it can only ever show baseline noise
  const rate = (rng) => planRequest(graph, rng, { root: "payment-service" });
  for (const plan of many(1000, rate)) {
    for (const step of plan) {
      if (step.service === "auth-service") assert.equal(step.cascadeFrom, null);
    }
  }
});

test("without chaos, errors are rare", () => {
  let steps = 0, errors = 0;
  for (const plan of many(2000, (rng) => planRequest(graph, rng))) {
    for (const s of plan) { steps++; if (s.level === "ERROR") errors++; }
  }
  assert.ok(errors / steps < 0.12, `baseline error rate ${errors / steps}`);
});

test("plans are reproducible for the same seed", () => {
  assert.deepEqual(planRequest(graph, seeded(7), { root: "order-service" }), planRequest(graph, seeded(7), { root: "order-service" }));
});
