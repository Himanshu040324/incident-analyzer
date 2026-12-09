// Live time to first flag, rule vs model, against the RUNNING Docker stack in shadow mode.
//
//   DETECTOR_MODE=shadow LOG_LEVEL=debug docker compose up -d detector
//   node scripts/liveShadowDelay.js [--runs-per-service=5] [--warm-s=20] [--chaos-s=30] [--gap-s=20]
//                                   [--intervals=500,150,300] [--api=http://localhost:4000] [--out=file.json]
//
// For each outage the simulator breaks one service (its truth file gives the exact start), and the
// detector's debug "shadow decision" lines (detectorCore.js) give every error's rule and model
// decision. TTFF = seconds from the chaos start to the first error OF THE BROKEN SERVICE that each
// detector flags. Errors of other services are ignored: in this simulator the rule is often already
// firing on busy callers because of background noise, which is not detection of this outage.
// "rule already firing" marks runs where the rule flagged the broken service in the 60 s before.
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")).map(([k, v]) => [k, v ?? true]),
);
const API = args.api || "http://localhost:4000";
const PER_SERVICE = Number(args["runs-per-service"] || 5);
const WARM_S = Number(args["warm-s"] || 20);
const CHAOS_S = Number(args["chaos-s"] || 30);
const GAP_S = Number(args["gap-s"] || 20);
const INTERVALS = String(args.intervals || "500,150,300").split(",").map(Number);
const ROOT = path.resolve(__dirname, "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const topology = JSON.parse(fs.readFileSync(path.join(ROOT, "topology.json"), "utf8"));
const names = Object.keys(topology.services);
const breakable = names.filter((s) => names.some((o) => topology.services[o].dependsOn.includes(s)));

async function scoreboard() {
  try {
    const res = await fetch(`${API}/api/analytics/detector`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function q(values, p) {
  const v = [...values].sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))] : NaN;
}

function decisionsSince(since) {
  const out = execFileSync("docker", ["compose", "logs", "detector", "--since", since, "--no-log-prefix", "--no-color"], {
    cwd: ROOT,
    maxBuffer: 512 * 1024 * 1024,
    encoding: "utf8",
  });
  const rows = [];
  for (const line of out.split("\n")) {
    if (!line.includes('"shadow"')) continue;
    try {
      const j = JSON.parse(line);
      if (j.shadow && j.ts) rows.push({ service: j.service, t: Date.parse(j.ts), rule: j.rule, ml: j.ml, outcome: j.shadow });
    } catch {
      /* not a JSON log line */
    }
  }
  return rows;
}

function analyse(truth, rows) {
  const runs = [];
  const starts = truth.filter((e) => e.event === "chaos_start");
  for (const s of starts) {
    const from = Date.parse(s.at);
    const to = from + s.durationMs;
    const own = rows.filter((r) => r.service === s.root && r.t >= from && r.t <= to).sort((a, b) => a.t - b.t);
    const first = (pred) => {
      const hit = own.find(pred);
      return hit ? (hit.t - from) / 1000 : Infinity;
    };
    runs.push({
      root: s.root,
      intervalMs: s.intervalMs,
      errors: own.length,
      firstError_s: own.length ? (own[0].t - from) / 1000 : null,
      rule_s: first((r) => r.rule === true),
      ml_s: first((r) => r.ml === true),
      mlUnavailable: own.filter((r) => r.ml === null).length,
      ruleAlreadyFiring: rows.some((r) => r.service === s.root && r.rule === true && r.t >= from - 60_000 && r.t < from),
    });
  }
  return runs;
}

function summary(runs, key) {
  const v = runs.map((r) => r[key]);
  const fmt = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : "never");
  return { median_s: fmt(q(v, 0.5)), p95_s: fmt(q(v, 0.95)), never: v.filter((x) => !Number.isFinite(x)).length, runs: v.length };
}

(async () => {
  const truthFile = path.join(os.tmpdir(), `shadow-truth-${Date.now()}.jsonl`);
  const since = new Date(Date.now() - 2000).toISOString();
  const before = await scoreboard();
  const plan = [];
  for (let i = 0; i < PER_SERVICE; i++) for (const root of breakable) plan.push({ root, intervalMs: INTERVALS[(i + breakable.indexOf(root)) % INTERVALS.length] });

  for (const [i, p] of plan.entries()) {
    const child = spawn(
      process.execPath,
      [path.join(ROOT, "simulator/index.js"), `--chaos-root=${p.root}`, `--chaos-after=${WARM_S}`, `--chaos-duration=${CHAOS_S}`, `--interval-ms=${p.intervalMs}`],
      { stdio: "ignore", env: { ...process.env, TRUTH_FILE: truthFile } },
    );
    await sleep((WARM_S + CHAOS_S + 3) * 1000);
    child.kill();
    console.log(`run ${i + 1}/${plan.length}: ${p.root} at ${p.intervalMs} ms`);
    if (i < plan.length - 1) await sleep(GAP_S * 1000);
  }
  await sleep(5000); // let the detector drain

  const truth = fs.readFileSync(truthFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  // the simulator does not know its interval; attach it from the plan, in order
  truth.filter((e) => e.event === "chaos_start").forEach((e, i) => (e.intervalMs = plan[i]?.intervalMs));
  const runs = analyse(truth, decisionsSince(since));
  const after = await scoreboard();
  const result = {
    runs,
    rule: summary(runs, "rule_s"),
    ml: summary(runs, "ml_s"),
    mlUnavailableDuringOutages: runs.reduce((n, r) => n + r.mlUnavailable, 0),
    ruleAlreadyFiringRuns: runs.filter((r) => r.ruleAlreadyFiring).length,
    scoreboardBefore: before,
    scoreboardAfter: after,
  };
  for (const r of runs) console.log(JSON.stringify(r));
  console.log(JSON.stringify({ rule: result.rule, ml: result.ml, mlUnavailableDuringOutages: result.mlUnavailableDuringOutages, ruleAlreadyFiringRuns: result.ruleAlreadyFiringRuns }));
  if (args.out) fs.writeFileSync(args.out, JSON.stringify(result, null, 2));
})().catch((e) => {
  console.error("failed:", e.message);
  process.exit(1);
});
