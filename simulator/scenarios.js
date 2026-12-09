// Labeled scenarios for the incident classifier (Phase 7). Pure: virtual time, seeded RNG,
// nothing is sent anywhere.
//
// A scenario is a stretch of normal traffic plus (maybe) one injected event. Every ERROR or
// CRITICAL log gets a label from WHERE IT CAME FROM, not from when it happened:
//
//   "incident"  produced by an injected real failure (the broken service, or a caller that
//               failed because of it)
//   "noise"     everything else: the normal background error rate, bursts that fix
//               themselves, deploy blips, services that are always noisy
//
// So an incident scenario still contains noise rows (the background errors around it),
// which is what makes the task non-trivial. Non-error logs carry label null.
//
// The label never goes through the production topic; see dataset.js.
const { createGraph, planRequest } = require("./flow");
const { SERVICES } = require("./schema");

const INCIDENT_TYPES = ["outage_cascade", "single_service_failure", "slow_burn", "incident_amid_noise"];
const NOISE_TYPES = ["self_resolving_burst", "deploy_spike", "noisy_service", "quiet"];
const SCENARIO_TYPES = [...INCIDENT_TYPES, ...NOISE_TYPES];

const DEPLOY_MESSAGES = ["Connection reset by peer", "Service restarting", "Health check failed during rollout"];

const MIN_WARMUP_MS = 60_000; // calm traffic before any event
const COLD_START_MAX_MS = 30_000; // a cold-start event begins within this long of the first log
const MIN_TAIL_MS = 60_000; //   and after it

function makeLog({ service, level, message, time, traceId, scenario, label }) {
  return {
    service,
    level,
    message,
    timestamp: new Date(time).toISOString(),
    traceId,
    scenarioId: scenario.id,
    scenarioType: scenario.type,
    label: level === "ERROR" || level === "CRITICAL" ? label : null,
  };
}

// Arrival times of a Poisson process with a (possibly changing) rate, in ms from `fromMs`.
//   rateAt(offsetMs) -> events per second
function arrivals(rng, fromMs, toMs, rateAt) {
  const times = [];
  let t = fromMs;
  for (;;) {
    const rate = Math.max(rateAt(t - fromMs), 0.001);
    t += (-Math.log(1 - rng()) / rate) * 1000;
    if (t >= toMs) return times;
    times.push(t);
  }
}

// Normal traffic, optionally with a service failing for [chaos.fromMs, chaos.toMs).
function baselineTraffic({ rng, graph, scenario, startMs, durationMs, intervalMs, chaos, noiseScale = 1, out }) {
  let seq = 0;
  for (let t = 0; t < durationMs; t += intervalMs * rng.float(0.8, 1.2)) {
    const active = chaos && t >= chaos.fromMs && t < chaos.toMs;
    const traceId = `${scenario.id}-t${seq++}`;
    let at = startMs + t;
    let calleeLabel = "noise"; // label of the error just below us in the call chain

    for (const step of planRequest(graph, rng, active ? { root: chaos.root } : null, noiseScale)) {
      const pool = SERVICES[step.service];
      let label = "noise";
      let message;

      if (step.level === "ERROR") {
        if (active && step.service === chaos.root) label = "incident";
        else if (step.cascadeFrom) label = calleeLabel; // inherits: a real cascade only if the callee's error was real
        message = step.cascadeFrom ? `Upstream ${step.cascadeFrom} failed` : rng.pick(pool.errors);
        calleeLabel = label;
      } else {
        message = rng.pick(step.level === "WARN" ? pool.warns : pool.infos);
        calleeLabel = "noise";
      }

      out.push(makeLog({ service: step.service, level: step.level, message, time: at, traceId, scenario, label }));
      at += rng.int(150, 450);
    }
  }
}

// Extra standalone errors on one service (not part of any traced request).
function emitErrors({ rng, scenario, service, times, messages, label, criticalChance, out }) {
  times.forEach((time, i) => {
    out.push(
      makeLog({
        service,
        level: rng.chance(criticalChance) ? "CRITICAL" : "ERROR",
        message: rng.pick(messages),
        time,
        traceId: `${scenario.id}-x${service}-${i}`,
        scenario,
        label,
      }),
    );
  });
}

const callable = (graph) => graph.services.filter((s) => graph.services.some((o) => graph.deps[o].includes(s)));

// Where in the scenario the event may start so it ends before the tail. A cold-start scenario
// (ctx.coldStart) places it in the first 30 s, before any service has a history: what a
// detector sees right after it (or the service) has started.
function placeEvent(rng, durationMs, eventMs, coldStart = false) {
  if (coldStart) return rng.int(0, COLD_START_MAX_MS);
  const latest = durationMs - MIN_TAIL_MS - eventMs;
  return rng.int(MIN_WARMUP_MS, Math.max(latest, MIN_WARMUP_MS));
}

const BUILDERS = {
  // A service breaks and the services that call it fail because of it.
  outage_cascade({ rng, graph, ctx }) {
    const lengthMs = rng.int(60, 150) * 1000;
    const fromMs = placeEvent(rng, ctx.durationMs, lengthMs, ctx.coldStart);
    return { chaos: { root: rng.pick(callable(graph)), fromMs, toMs: fromMs + lengthMs } };
  },

  // One service fails at a steady rate; nothing else is affected.
  single_service_failure({ rng, graph, ctx }) {
    const lengthMs = rng.int(60, 180) * 1000;
    const fromMs = placeEvent(rng, ctx.durationMs, lengthMs, ctx.coldStart);
    const service = rng.pick(graph.services);
    const rate = rng.float(0.8, 3.5);
    return {
      extras: [{ service, fromMs, toMs: fromMs + lengthMs, rateAt: () => rate, label: "incident", critical: 0.1, distinct: 2 }],
    };
  },

  // A degradation: the error rate climbs steadily and never recovers within the scenario.
  slow_burn({ rng, graph, ctx }) {
    const lengthMs = rng.int(150, 300) * 1000;
    const fromMs = placeEvent(rng, ctx.durationMs, lengthMs, ctx.coldStart);
    const service = rng.pick(graph.services);
    const peak = rng.float(1.2, 3);
    return {
      extras: [
        {
          service,
          fromMs,
          toMs: fromMs + lengthMs,
          rateAt: (offsetMs) => 0.05 + (peak - 0.05) * (offsetMs / lengthMs),
          label: "incident",
          critical: 0.1,
          distinct: 2,
        },
      ],
    };
  },

  // A real outage somewhere while another service is always noisy: the hard case.
  incident_amid_noise({ rng, graph, ctx }) {
    const outage = BUILDERS.outage_cascade({ rng, graph, ctx });
    const noisy = BUILDERS.noisy_service({ rng, graph: { ...graph, services: graph.services.filter((s) => s !== outage.chaos.root) }, ctx });
    return { ...outage, extras: noisy.extras };
  },

  // A short burst of errors that stops by itself.
  self_resolving_burst({ rng, graph, ctx }) {
    const lengthMs = rng.int(5, 25) * 1000;
    const fromMs = placeEvent(rng, ctx.durationMs, lengthMs, ctx.coldStart);
    const service = rng.pick(graph.services);
    const rate = rng.float(0.8, 1.5);
    return {
      extras: [{ service, fromMs, toMs: fromMs + lengthMs, rateAt: () => rate, label: "noise", critical: 0.02, distinct: 1 }],
    };
  },

  // Errors for a few seconds while a service restarts after a deploy.
  deploy_spike({ rng, graph, ctx }) {
    const lengthMs = rng.int(20, 45) * 1000;
    const fromMs = placeEvent(rng, ctx.durationMs, lengthMs, ctx.coldStart);
    const service = rng.pick(graph.services);
    const rate = rng.float(1, 3);
    return {
      extras: [
        {
          service,
          fromMs,
          toMs: fromMs + lengthMs,
          rateAt: (offsetMs) => rate * Math.exp((-2.5 * offsetMs) / lengthMs), // decays as the rollout finishes
          label: "noise",
          critical: 0,
          distinct: 1,
          // half the time the deploy errors look like the service's usual ones
          messages: rng.chance(0.5) ? DEPLOY_MESSAGES : null,
        },
      ],
    };
  },

  // A service that logs a lot of harmless errors all the time.
  noisy_service({ rng, graph, ctx }) {
    const service = rng.pick(graph.services);
    const rate = rng.float(0.3, 1.2);
    return {
      extras: [{ service, fromMs: 0, toMs: ctx.durationMs, rateAt: () => rate, label: "noise", critical: 0.01, distinct: 2 }],
    };
  },

  quiet() {
    return {};
  },
};

// Build one scenario. Returns { scenario, logs } with logs sorted by time.
//   rng       seeded rng (see rng.js), consumed only by this scenario
//   topology  parsed topology.json
//   intervalRange  [lo, hi] ms between requests, drawn log-uniformly per scenario so request
//                  rates spread evenly over an order of magnitude; default: uniform 300-800 ms
//   coldStartShare share of scenarios whose event starts in the first 30 s (default 0)
//   noiseScaleRange [lo, hi]: background ERROR/WARN rate multiplier drawn per scenario (default:
//                  always 1, the live simulator's level; 0 = a system with no background errors)
//   messageVariety  draw 1-3 distinct messages for every injected event, incident or noise
//                  (default: fixed per type, which lets "one message type" stand in for "noise")
// With the defaults, no extra random numbers are drawn, so old seeds give the same data.
function generateScenario({ id, type, rng, topology, startMs, durationMs = 480_000, intervalRange = null, coldStartShare = 0, noiseScaleRange = null, messageVariety = false }) {
  if (!BUILDERS[type]) throw new Error(`unknown scenario type "${type}"`);

  const graph = createGraph(topology);
  const scenario = { id, type };
  const intervalMs = intervalRange
    ? Math.round(Math.exp(rng.float(Math.log(intervalRange[0]), Math.log(intervalRange[1]))))
    : rng.int(300, 800);
  const coldStart = coldStartShare > 0 && rng.chance(coldStartShare);
  const noiseScale = noiseScaleRange ? rng.float(noiseScaleRange[0], noiseScaleRange[1]) : 1;
  const plan = BUILDERS[type]({ rng, graph, ctx: { durationMs, coldStart } });

  const out = [];
  baselineTraffic({ rng, graph, scenario, startMs, durationMs, intervalMs, chaos: plan.chaos, noiseScale, out });

  for (const e of plan.extras ?? []) {
    const distinct = messageVariety ? rng.int(1, 3) : e.distinct;
    const messages = e.messages ?? rng.shuffle(SERVICES[e.service].errors).slice(0, distinct);
    emitErrors({
      rng,
      scenario,
      service: e.service,
      times: arrivals(rng, startMs + e.fromMs, startMs + e.toMs, (offsetMs) => e.rateAt(offsetMs)),
      messages,
      label: e.label,
      criticalChance: e.critical,
      out,
    });
  }

  out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  const event = plan.chaos
    ? { kind: "chaos", root: plan.chaos.root, fromMs: plan.chaos.fromMs, toMs: plan.chaos.toMs }
    : plan.extras?.length
      ? { kind: "extra", service: plan.extras[0].service, fromMs: plan.extras[0].fromMs, toMs: plan.extras[0].toMs }
      : null;

  return { scenario: { ...scenario, intervalMs, coldStart, noiseScale, durationMs, startMs, event }, logs: out };
}

module.exports = { generateScenario, SCENARIO_TYPES, INCIDENT_TYPES, NOISE_TYPES, DEPLOY_MESSAGES };
