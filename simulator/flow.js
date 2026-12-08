// Plans one distributed request: which services it touches, in what order they log,
// and at what level. Pure (inject `rng`) so it can be tested deterministically.
//
// Real services log an error AFTER the call they depend on has failed, so the plan is
// returned bottom-up: the deepest dependency first, its callers after it.

const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

function closure(start, edges) {
  const seen = new Set();
  const stack = [...(edges[start] || [])];
  while (stack.length) {
    const n = stack.pop();
    if (seen.has(n)) continue;
    seen.add(n);
    stack.push(...(edges[n] || []));
  }
  return seen;
}

function createGraph(definition) {
  const deps = {};
  for (const [name, spec] of Object.entries(definition.services)) deps[name] = spec.dependsOn || [];
  const services = Object.keys(deps);
  const reaches = (from, target) => from === target || closure(from, deps).has(target);
  return { services, deps, reaches };
}

// Level of a healthy request step. noiseScale multiplies the background ERROR (5%) and WARN
// (15%) rates: 1 is the live simulator's normal, 0 a system with no background errors at all.
// Exactly one random number is drawn either way.
function baselineLevel(rng, noiseScale = 1) {
  const r = rng();
  if (r < 0.05 * noiseScale) return "ERROR";
  if (r < 0.2 * noiseScale) return "WARN";
  return "INFO";
}

// chaos: null, or { root } meaning `root` is currently broken.
// Returns [{ service, level, cascadeFrom }] in emit order (callee before caller).
// cascadeFrom is the failed callee that caused this service's error, else null.
function planRequest(graph, rng, chaos = null, noiseScale = 1) {
  // 1. entry point
  let entryPool = graph.services;
  if (chaos) entryPool = graph.services.filter((s) => graph.reaches(s, chaos.root));
  const entry =
    graph.services.includes("api-gateway") && entryPool.includes("api-gateway") && rng() < 0.7
      ? "api-gateway"
      : pick(rng, entryPool);

  // 2. follow calls downward
  const path = [entry];
  let current = entry;
  for (;;) {
    const deps = graph.deps[current];
    if (deps.length === 0) break;

    if (chaos && !path.includes(chaos.root)) {
      // keep walking towards the broken service so the request actually hits it
      path.push((current = pick(rng, deps.filter((d) => graph.reaches(d, chaos.root)))));
    } else if (rng() < (chaos ? 0.4 : 0.75)) {
      path.push((current = pick(rng, deps)));
    } else {
      break;
    }
  }

  // 3. decide levels bottom-up
  const plan = [];
  let calleeFailed = null; // the service just below us in the path, if it errored
  for (const service of [...path].reverse()) {
    let level;
    let cascadeFrom = null;

    if (chaos && service === chaos.root && rng() < 0.85) {
      level = "ERROR"; // the injected failure: the true root cause
    } else if (calleeFailed && rng() < 0.8) {
      level = "ERROR"; // failed because the service it calls failed
      cascadeFrom = calleeFailed;
    } else {
      level = baselineLevel(rng, noiseScale);
    }

    plan.push({ service, level, cascadeFrom });
    calleeFailed = level === "ERROR" ? service : null;
  }
  return plan;
}

module.exports = { createGraph, planRequest, baselineLevel };
