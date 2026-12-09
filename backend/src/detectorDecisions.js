// Shadow-mode scoreboard: one Redis hash of counters, bumped per error by the detector.
//   both_flag / both_quiet   rule and model agree
//   rule_only / ml_only      they disagree (the interesting rows)
//   ml_unavailable           the model could not answer (timeout, down, breaker open)
const DECISIONS_KEY = "detector:decisions";
const OUTCOMES = ["both_flag", "both_quiet", "rule_only", "ml_only", "ml_unavailable"];

async function readDecisions(redis) {
  const raw = (await redis.hgetall(DECISIONS_KEY)) || {};
  const counts = Object.fromEntries(OUTCOMES.map((k) => [k, Number(raw[k] || 0)]));
  const total = OUTCOMES.reduce((n, k) => n + counts[k], 0);
  return { ...counts, total };
}

module.exports = { DECISIONS_KEY, OUTCOMES, readDecisions };
