# Incident Analyzer — Improvement Plan

Starting point: honest review score **58/100**. Target after this plan: **80+**.

This plan fixes every weakness found in the review, builds every suggestion, and adds one new feature:
an **ML classifier that decides whether an incoming log is a real incident-worthy event or normal error noise**.

---

## 1. Goals

| # | Goal | Why it matters |
|---|------|----------------|
| G1 | **Truthful docs**: every README claim matches the code | Overclaiming is the fastest way to lose credibility |
| G2 | **Correctness under concurrency and failure**: atomic dedup, stable fingerprints, correct incident lifecycle | A monitoring tool that pages wrongly is worse than none |
| G3 | **Defensible root-cause analysis**: topology-aware, time-bounded, ranked, with documented limits | This is the headline feature and currently the weakest |
| G4 | **Robust, scalable pipeline**: bulk indexing, idempotency, DLQ, graceful shutdown, separate processes | Makes the "distributed" claim real |
| G5 | **ML incident classifier**: learned model beats the fixed threshold rule, measured honestly | The new differentiating feature |
| G6 | **Tests + CI**: unit, integration, GitHub Actions | Proves it works and keeps it working |
| G7 | **Hardening**: config, validation, pagination, indexes, auth | Basic production hygiene |
| G8 | **Measured performance**: real throughput and latency numbers | One real number beats ten adjectives |

---

## 2. How to use this plan with Claude Code

- Work **one session = one chunk** (see the table in section 4). Commit at the end of each chunk, then start a fresh session.
- Start every session with: *"Read IMPROVEMENT_PLAN.md and do Chunk N only. Don't touch other phases."*
- Create a branch per phase, for example `phase-2-correctness`. Merge to `master` only when that phase's "Done when" list passes.
- Each phase ends with **Done when** checks. Don't move on until they pass.
- Write real commit messages (`fix: make alert dedup atomic with SET NX`).

---

## 3. Phases

### Phase 1 — Housekeeping, config, and truthful README  *(small)*

**Fixes:** README overclaims, hardcoded hosts, noisy repo, junk `.gitignore`.

**Steps**
1. Create `backend/src/config/env.js`: load `.env` with dotenv, validate required vars (fail fast on a missing one), export a single typed config object. Cover Kafka brokers, ES URL, Mongo URI, Redis host/port, API port, CORS origin, thresholds, Slack URL (optional).
2. Replace every hardcoded `localhost:*` and the port and CORS origin with config values.
3. Add `.env.example` (committed) with every variable documented.
4. Clean `.gitignore` (remove the chat link and phase notes; add `coverage/`, `*.log`, `models/*.pkl` if needed).
5. Delete the ~70 lines of commented-out code in `causalLinker.js`. Replace the emoji `console.log` calls with a small logger (`pino`), with levels: debug for the causal trace spam, info for lifecycle.
6. Rewrite `readme.md`:
   - Remove the fake project structure and the leftover AI sentence at the end.
   - Correct setup steps (per-folder `npm install`, `.env`, which processes to run).
   - Add a "Known limitations" section (honest about the causal heuristic until Phase 5 fixes it).

**Done when:** the app runs with only `.env` changes, README setup steps work from a clean clone, and no `localhost` literals remain in `backend/src`.

---

### Phase 2 — Correctness fixes (with tests alongside)  *(medium; split in 2 chunks)*

> **Status:** Step 2a and CI (Phase 3) done. Step 2b done (81 tests): atomic dedup, incident-first ordering, stable fingerprint, recurrence updates, atomic PATCH, ID validation, `express.json()`. Not done: the detector still groups by service rather than error type (deferred to the ML phase).

**Fixes:** racy dedup, alert before incident save, unstable fingerprint, non-atomic PATCH, invalid ObjectId 500s, no tests.

**Step 2a: pure logic + test harness**
1. Add Jest (or Vitest) to `backend`. Wire `npm test`.
2. Extract the sliding-window logic from `anomalyDetector.js` into a pure module (`windowCounter.js`) that takes an injectable clock. Unit-test: window pruning, threshold boundary (`>` vs `>=`), multiple services isolated, CRITICAL escalation.
3. Extract `buildFingerprint` and test it (see 2b for the new definition).

**Step 2b: lifecycle fixes**
1. **Atomic dedup:** replace GET → fire → SET with a single `SET key val NX EX ttl`. If it returns null, suppress. Add a test with two concurrent calls, where exactly one fires.
2. **Order of operations:** create the incident in Mongo first, then notify (Slack, socket). If the notify fails, the incident still exists. If the incident insert fails, release the Redis key.
3. **Stable fingerprint:** fingerprint = `service + normalized errorType`. Remove `severity` from the key. Normalize messages (strip numbers, UUIDs, IDs) so "timeout after 3021ms" and "timeout after 2987ms" are one type.
4. **Update, don't just suppress:** when the fingerprint matches an *open* incident, `$inc` its `count`, set `lastSeenAt`, and raise `severity` if it escalated. Keep the suppressed counter in Redis for the dashboard.
5. **Atomic PATCH:** use a conditional `findOneAndUpdate({_id, status: "open"}, ...)` so double-clicks can't race. Return 409 on conflict.
6. **Validate IDs:** one shared `validateObjectId` middleware, returning 400 instead of 500.
7. **Add `app.use(express.json())`** in `server.js`. It is missing, so `PATCH /api/incidents/:id` currently throws on `req.body` (found while doing Phase 1). Add a test that hits the route.
8. Validate Slack config: if `SLACK_WEBHOOK_URL` is unset, skip cleanly with a debug log, and don't call `axios.post(undefined)`.
9. Tests: state machine transitions (every legal and illegal one), the dedup race, fingerprint normalization.

**Done when:** `npm test` is green with at least 15 tests, and the concurrent-dedup test proves a single fire.

---

### Phase 3 — CI  *(tiny; can be merged into the Phase 2 session)*

1. GitHub Actions workflow: install, lint, test on every push and PR.
2. Add ESLint to the backend with a minimal config.
3. Add a status badge to the README.

**Done when:** CI is green on a PR.

---

### Phase 4 — Pipeline robustness and process split  *(large; split in 3 chunks)*

**Fixes:** per-message ES indexing, no retries or DLQ, one malformed message crashes the detector, everything in one process, in-memory state lost on restart, no graceful shutdown.

> **Status:** Step 4a done (three processes, Redis pub/sub relay, batched live logs). Step 4b done (bulk, idempotent ids, DLQ, retry/backoff, offset-safe graceful stop; 134 tests) and **verified live** on 2026-12-07: DLQ routing of 4 poison-message types, a ~70 s Elasticsearch outage with 653/653 offsets present afterwards, and backlog drain after restart. Not verified: multi-partition / multi-instance consumption and SIGTERM shutdown. Next: 4c.

**Step 4a: separate entry points**
1. Split into `apps/api.js`, `apps/indexer.js`, `apps/detector.js`. `server.js` no longer starts consumers.
2. Add npm scripts for each. Socket emits: the indexer can't call `getIo()` any more, so publish "new-log" and "new-incident" events through **Redis pub/sub** (or a Kafka topic). The API subscribes and emits to clients.
3. Throttle/batch the `new-log` socket emit (for example, send at most one batch every 250 ms).

**Step 4b: indexer robustness**
1. **Bulk indexing:** buffer messages (for example 500 messages or 1 s, whichever first) and use `esClient.bulk`.
2. **Idempotency:** use `_id = topic-partition-offset` so a replay overwrites rather than duplicates.
3. Wrap parsing in try/catch. Bad messages go to a **dead-letter topic** `logs.dlq`, with the error attached.
4. Retry with exponential backoff on ES errors. Only commit offsets after the bulk succeeds.
5. Graceful shutdown on SIGINT/SIGTERM: flush the buffer, commit offsets, disconnect.

> **Status:** Step 4c done and verified live (185 tests): Redis window state (survives restart, idempotent), malformed-message handling, `fromBeginning` decided per consumer, Mongo indexes confirmed by `explain()`, daily ES indices + ILM delete policy. Retention deletion itself not observed (needs 7 days). Phase 4 is complete.

**Step 4c: detector state and replay**
1. Move the sliding-window state from an in-memory `Map` to Redis (sorted set per service, scored by timestamp), so a restart or rebalance doesn't reset it.
2. Make the detector handle a malformed message without throwing.
3. Decide on `fromBeginning` deliberately: committed offsets with `fromBeginning: false` for first run, and document that behavior.
4. Add Mongo indexes (`status`, `createdAt`, `service`, `fingerprint`) and ES lifecycle (retention policy, for example delete after 7 days).

**Done when:** you can kill and restart the indexer and detector mid-run with no lost logs, no duplicates in ES, and no lost window state. Run two indexer instances in the same group and watch partitions split.

---

### Phase 5 — Root-cause analysis v2  *(medium; split in 2 chunks)*

**Fixes:** causal links to arbitrary stale incidents, order-dependent links, no topology, root cause = "no incoming edge".

> **Status:** Step 5a done and verified live against ground truth (245 backend + 7 simulator tests): topology file shared by simulator and backend, cause-before-effect + dependency + time-window rules, transitive reduction, order-independent linking with reconciliation, durable link sweeper. Live chaos run (payment-service broken): 37 links, 0 rule violations, graph root = payment-service. Not done (5b): ranking/confidence, `docs/root-cause.md`, accuracy over ~50 runs.

**Step 5a: topology and correct linking**
1. Define a **service dependency graph** (`topology.json`), for example `api-gateway → auth-service → payment-service → database`. Use it in the simulator so failures actually propagate **down** the dependency path, not in random order.
2. Link incidents only when **all** hold: same trace, upstream service is a real dependency of the downstream one, the upstream error occurred before the downstream one, and the upstream incident's time window overlaps (within a bounded window, for example ±60 s). No more "latest incident ever".
3. **Handle ordering:** if the upstream incident doesn't exist yet, store a pending link and resolve it when the upstream incident opens (or re-run linking on every new incident, both directions).
4. Remove the verbose per-step logging (debug level only).

> **Status (5b):** Done. `rootCause.js` ranks candidates (coverage 0.4 / depth 0.3 / earliest 0.3, plus a link-support rule), the graph API returns `rootCandidates` with confidence and reasons, drawer and graph show them, BFS is cycle-safe and capped, `docs/root-cause.md` written, 263 backend tests. Measured offline (`npm run eval:root-cause`): 177/200 = 88.5% top-1 over 4 seeds (90% on the 3 seeds not used for tuning) vs 25.5% for the earliest-incident baseline. Accuracy comes from an in-memory harness on simulator traffic, not from live Kafka/ES runs.

**Step 5b: ranking and honesty**
1. Rank root-cause candidates: earliest error in the trace, deepest in the dependency chain, and highest trace coverage, producing a **confidence score** per candidate.
2. Return `rootCandidates: [{incidentId, score, reasons[]}]` from the graph API, and show the score and reasons in the drawer and graph.
3. Guard against cycles in the BFS and graph. Cap graph size.
4. Write `docs/root-cause.md`: the algorithm, assumptions, and **limitations** (correlation, not proof of causation).
5. Tests: chain A→B→C linking, out-of-order arrival, stale-incident rejection, cycle safety.

**Done when:** in chaos mode the graph consistently points at the true injected root service (the simulator knows which one it broke), and you can show that as a measured accuracy over, say, 50 chaos runs.

---

### Phase 6 — Hardening and API quality  *(medium; 1 chunk)*

> **Status:** Done and verified live (328 backend tests, 9/9 mutations caught). Deviations from the list below: no `zod`, `helmet` or `express-rate-limit` (hand-written validation, security headers and limiter, no new dependencies); the suppressed total is now "last 24 h" from hourly counters rather than a lifetime sum of per-fingerprint keys; the rate limiter is per-process memory. `/readyz` verified against a wrong Elasticsearch URL (503, names it).

**Fixes:** no auth, open CORS, unbounded `size`, no pagination, no input validation.

1. Input validation with `zod` for query and body params (`/logs`, `PATCH`).
2. Cap `size` (max 200). Add cursor or `page`/`limit` pagination to `/logs` and `/incidents`; include `status` filter on `/incidents` (not just open).
3. API key auth (header) for mutating routes; restrict CORS to the configured origin.
4. Rate limiting (`express-rate-limit`). Add `helmet`.
5. Consistent error shape `{ error, code }`. Central Express error handler.
6. Health endpoints: `/healthz` (process up) and `/readyz` (Kafka, ES, Mongo, Redis reachable).
7. Reduce the cost of `/analytics/summary`: replace the Redis `SCAN` with a maintained counter, and cache the result for a few seconds.

**Done when:** an invalid request returns a clean 400, unauthenticated PATCH returns 401, and `/readyz` reflects a stopped dependency.

---

### Phase 7 — ML incident classifier  *(largest; split in 4 chunks)*

**Goal:** decide whether an incoming log (or short window of logs) is **a real incident** (needs paging) or **ordinary error noise** (a one-off, retriable, expected error). This replaces or augments the fixed rule "more than 5 errors in 60 s".

**Be honest about the data.** There is no real labeled production data, so labels come from the simulator, which knows ground truth:
- *Incident*: failures injected by chaos mode, or a sustained burst that propagates across a trace.
- *Noise*: isolated random ERRORs from normal mode.

A model trained on simulator data will look great and may not generalize, and that is a property of synthetic data, not a flaw to hide. The plan below makes the evaluation honest: compare to the rule baseline, test on **held-out scenarios the model never saw**, and document the gap.

> **Status (7a):** Done. `simulator/scenarios.js` + `simulator/dataset.js` generate 8 labeled scenario types (4 incident, 4 noise), split by scenario (60/20/20, stratified): seed 1 gives 192 scenarios, 414k logs, 76k labeled rows. Labels come from the origin of each error and never go through the production topic. The current rule scores precision 0.51 / recall 0.99 on the test split, so there is something to improve. Documented in `docs/dataset.md`. Not done: windows-vs-rows labeling rule and the formal baseline (7b).

**Step 7a: ground truth and dataset**
1. Extend the simulator: every log carries a hidden `label` (`incident` / `noise`) and `scenarioId`. Do **not** send the label through the production topic; write labeled data to a separate file or topic (`logs.labeled`) used only for training and evaluation.
2. Add **more scenario variety** so the model has to learn something real: slow-burn degradations, bursts that stop on their own, single-service failures, cascading failures, noisy-but-harmless services (high error rate that is normal for them), and deploy-time error spikes.
3. Generate a dataset (≥ 50k rows) split **by scenario, not by row**, into train, validation and test, to avoid leakage (neighboring logs from the same scenario are near-duplicates).

> **Status (7b/7c):** Done offline (Chunk 11). `ml/` has causal streaming features (23 numeric, tests prove no future leakage, golden test shares the Node message normaliser), the current-rule and tuned-rule baselines, 14 candidate models selected on validation, and a held-out evaluation: model precision 0.917 / recall 0.992 vs current rule 0.514 / 0.993 vs tuned rule 0.907 / 0.642; PR-AUC 0.993. Ablations, unseen-scenario-type and fresh-seed checks in `docs/ml-evaluation.md`. Model saved as `ml/models/model-v1.{joblib,json}`. Not done: serving, integration, shadow mode (Chunk 12); page-level metrics.

> **Status (7d):** Built and verified live in shadow mode (Chunk 12). FastAPI service `ml/serving` runs the same `features.py` as training (parity check: 17,077 test rows, max difference 0.00005, 0 decision changes); detector has `DETECTOR_MODE=rule|shadow|ml` with 300 ms timeout, circuit breaker and rule fallback; incidents store `ml` (probability, model version, top features); dashboard drawer shows "ML confidence" and False alarm / Real incident buttons (`POST /api/incidents/:id/feedback`); `GET /api/analytics/detector` shows the shadow scoreboard. **The live shadow run found that the model flags outages much later than the rule (7-35 s vs 1-5 s), so the "ML beats the rule" goal is NOT met in practice yet; default stays `rule`.** See [docs/ml-serving.md](docs/ml-serving.md) and items 16-19 below.

**Step 7b: features and baseline**
1. Features computed over a sliding window per service (these must be computable at inference time, from Redis state):
   - error count, error rate, WARN-to-ERROR ratio over 30 s, 60 s, 5 min
   - rate of change (current window vs previous window)
   - number of distinct services with errors in the same trace(s)
   - distinct error messages (normalized) in the window, and the fraction that is new
   - fraction of errors that are CRITICAL
   - time since this error type was last seen, service's historical baseline error rate
   - message text features (TF-IDF of the normalized message, or message-template ID)
2. **Baseline first:** score the existing threshold rule on the test set (precision, recall, F1). The ML model has to beat this number or it isn't worth shipping.

**Step 7c: train and evaluate (Python)**
1. `ml/` folder: Python, scikit-learn. Start with logistic regression, then gradient boosting (LightGBM or sklearn `HistGradientBoostingClassifier`). Start simple. Don't use deep learning.
2. Handle class imbalance (class weights), tune the threshold on the validation set for the desired precision-recall tradeoff (for paging, **precision matters**: false pages cause alert fatigue).
3. Report on the **held-out test set**: precision, recall, F1, PR-AUC, confusion matrix, and per-scenario-type breakdown. Compare against the rule baseline in a table. Add feature importance and a few misclassified examples with an explanation.
4. Save the model plus its feature schema and version (`model-v1.joblib`, `model-v1.json`).

**Step 7d: integrate into the pipeline**
1. Serve the model with a small **FastAPI** service (`POST /predict` → `{probability, label, modelVersion, topFeatures}`), containerized. (Alternative: export to ONNX and run inside Node with `onnxruntime-node`, avoiding a second runtime. Choose ONNX if you want fewer moving parts; choose FastAPI if you want easier iteration.)
2. In the detector: compute window features, call the model with a **short timeout**, and fall back to the rule-based threshold if the service is down or slow. Never let the ML service become a single point of failure.
3. Run in **shadow mode first**: log both decisions (rule vs ML) for every window, without acting on ML. Compare disagreements.
4. Then switch on with a feature flag (`DETECTOR_MODE=rule|ml|shadow`). Store `modelVersion`, `probability` and `topFeatures` on the incident so the dashboard can show **why** it was flagged.
5. Dashboard: show "ML confidence" and the top contributing features on the incident drawer. Add a **"false alarm" button** that stores analyst feedback, and use this feedback for retraining later.
6. Tests: feature computation determinism, fallback on timeout, feature-schema version mismatch rejected.

**Done when:** the held-out comparison table is in `docs/ml-evaluation.md`, shadow mode has run through a long simulation, and the ML detector beats the rule baseline on precision at comparable recall (or you've documented honestly where it doesn't).

**Honest limits to write down:** synthetic labels, simulator-specific patterns, no concept-drift handling yet, and retraining is manual.

---

### Phase 8 — Dockerize and benchmark  *(medium; 1–2 chunks)*

> **Status (8a):** Done and verified live (Chunk 13). Dockerfiles for backend (api/indexer/detector), ML service and frontend (nginx); compose with health checks and `service_healthy` ordering; 3 indexers share 3 partitions; SIGTERM shutdown exits 0. Details and limits: [docs/docker.md](docs/docker.md).

**Step 8a: containers**
1. Dockerfile for api, indexer, detector, ML service, and the frontend (nginx).
2. Extend `docker-compose.yml` with all app services plus healthchecks and `depends_on` conditions. One command: `docker compose up`.
3. Run the indexer with `--scale indexer=3` and show the partition assignment.

> **Status (8b + Phase 9 partial):** `simulator/loadtest.js` (throughput, ingest-to-dashboard latency, lag, loss check, incident-time probe) and [docs/benchmarks.md](docs/benchmarks.md) with raw data. Frontend: template assets removed, loading/error states on incidents and details, acknowledge/resolve UI. **Not done:** demo GIF/video, live re-measure of root-cause accuracy (item 10), ES bulk timings, repeated clean benchmark runs, final review pass.

**Step 8b: benchmark**
1. A load-test script (extend the simulator with a `--rate` flag) to push N logs/s.
2. Measure: sustained throughput, p50/p95 **ingest-to-dashboard latency**, consumer lag, detector latency (rule vs ML), ES bulk times.
3. Record results in `docs/benchmarks.md` with the machine spec, so the numbers are reproducible. Put the headline numbers in the README.

**Done when:** a stranger can clone, run `docker compose up`, and see a working dashboard, and the README contains measured numbers.

---

### Phase 9 — Final polish  *(small)*

1. Update the README with the real architecture diagram, an accurate feature list, ML results, benchmark numbers, and a "Limitations & future work" section.
2. Add a 60–90 second demo GIF or video (chaos mode, an incident appears, the graph shows the root cause, the ML confidence shown).
3. Frontend: remove unused template assets (`hero.png`, `react.svg`), add loading and error states for each panel.
4. Final review pass: run the review again against this plan's goals.

---

## 4. Session schedule (what to build with Claude Code at a time)

| Chunk | Contents | Size | Notes |
|-------|----------|------|-------|
| 1 | Phase 1 (all) | S | Safe warm-up; everything else depends on config |
| 2 | Phase 2a + CI (Phase 3) | M | Test harness first, so later changes are protected |
| 3 | Phase 2b | M | The most valuable bug fixes |
| 4 | Phase 4a | M | Process split and Redis pub/sub; riskiest refactor, do alone |
| 5 | Phase 4b | M | Bulk, idempotency, DLQ, shutdown |
| 6 | Phase 4c | M | Redis window state, indexes, retention |
| 7 | Phase 5a | M | Topology plus linking; touches the simulator |
| 8 | Phase 5b | M | Ranking, docs, accuracy measurement |
| 9 | Phase 6 | M | Hardening |
| 10 | Phase 7a | M | Labeled scenarios and dataset |
| 11 | Phase 7b + 7c | M | Features, baseline, training, evaluation (Python) |
| 12 | Phase 7d | L | Integration, shadow mode, dashboard changes |
| 13 | Phase 8a | M | Docker for everything |
| 14 | Phase 8b + Phase 9 | M | Benchmarks, docs, polish |

**14 sessions total.** Rules of thumb:
- Never combine Phase 4a with anything else, or Phase 7d with anything else.
- If a session starts drifting past what fits comfortably, stop, commit what's green, and carry the rest into the next chunk.
- If time is short, the **minimum set that moves the score most is chunks 1, 2, 3, 7, 8, 10–12** (truthful README, tests, correctness, defensible root cause, ML).

---

## 4b. Open items to resolve (carried over from chunks 1–9)

Things found along the way that are **not done yet**. Tick them off when fixed.

| # | Item | Why it matters | Planned in |
|---|------|----------------|------------|
| 1 | [x] (2026-12-09, owner's OK: backend/scripts/cleanupLegacyLinks.js removed 43 pre-Phase-5a incidents and 140 links touching them, incl. 26 later links to stale old incidents; backed up first, restore tested; 0 dangling links) Clear old heuristic links (`incident_links`, old `incidents`) from the dev Mongo database | Old links merge unrelated incidents, so root-cause graphs look wrong and confidence is low. Needs the owner's OK before deleting | Start of chunk 10 |
| 2 | [x] Auto-close idle incidents (done in chunk 10: `idleCloser.js`, 15 min idle, resolvedAt = last seen) | Incidents never close and absorb later bursts of the same error as "recurrences", however old. Dataset lifecycles need to be sensible | Chunk 10 |
| 3 | [x] (done in chunk 13: 3 partitions, 3 indexers verified owning one each; detector with several instances still untested) Raise `logs.raw` to 3 partitions and test several consumers per group | Multi-partition and multi-instance behaviour is untested; the topic currently has 1 partition | Chunk 13 (Docker) |
| 4 | [x] (chunk 13: SIGTERM -> clean exit 0 in api/indexer/detector containers) Verify graceful shutdown on SIGINT/SIGTERM | Cannot be checked on Windows; needs Linux containers | Chunk 13 |
| 5 | [x] (chunk 14: buttons in drawer, key via VITE_API_KEY; list does not refresh until reload) Acknowledge/resolve buttons in the dashboard (with a way to supply the API key) | Only the API can ack/resolve today, so incidents stay open | Chunk 14 |
| 6 | [x] (gone when the compose recreate reset Elasticsearch; no migration) Delete or migrate the legacy `logs` Elasticsearch index (3,367 docs) | No longer searched and never expires | Chunk 13 |
| 7 | [ ] Make the rate limiter shared (Redis) | Per-process memory: each API instance has its own budget | When running several API instances (Chunk 13+) |
| 8 | [x] (2026-12-10: timing half done and checked live, see section 8: the window runs on event time with a per-service high-water mark, late errors are ignored, errors older than 5 min are not paged; offline root cause unchanged at 177/200; grouping by error type stays future work) Detector window uses processing time and groups by service, not error type | A slow consumer shifts windows; unrelated errors in one service add up | Revisit with the ML classifier (chunks 10–12) |
| 9 | [ ] Replace hand-written validation, headers and limiter with `zod`, `helmet`, `express-rate-limit` (optional) | Cosmetic; current code is tested | Chunk 14, optional |
| 10 | [x] (2026-12-09: 52 live outages with quiet gaps, 52/52 correct, 95% CI 93-100%, 13/13 per service; overlapping outages stay item 31; see docs/root-cause.md) Re-measure root-cause accuracy on live (Kafka/ES) runs, not just the offline harness | The 88.5% figure is simulator-only | Chunk 14 (benchmarks) |
| 11 | [~] (per-type results reported in docs/ml-evaluation.md; label noise remains) Early slow-burn rows are labeled `incident` but look like background noise | Label noise at the edges of slow-burn scenarios caps achievable accuracy; report per-type results | Chunk 11 (evaluation) |
| 12 | [x] (ablation: text features add nothing, shortcut not learned) `deploy_spike` messages (half of them) never occur in incident scenarios | A text feature can learn "deploy wording = noise" as a shortcut; report results with and without message features | Chunk 11 |
| 13 | [x] (decided: predict per error row from causal features; windows are inputs only) Rows vs windows: labels are per row, features are windows | A window holding both kinds of rows needs a documented labeling rule | Chunk 11 (first step) |
| 14 | [~] (fresh seed evaluated; splits still small, still synthetic) Held-out splits are small (5 scenarios per type each); dataset never compared with live simulator traffic | Per-type numbers are noisy; synthetic-only evidence | Chunk 11 (generate more seeds), Chunk 14 |
| 15 | [x] (done with item 1) Dev database still holds the old heuristic links (item 1) and awaits the owner's OK to clear | See item 1 | Owner decision |
| 16 | [~] (final, 2026-12-10: hybrid detection tried offline in chunk H1 and failed its bar, no-go: false pages 92.5% test / 100% fresh seed, same as the rule, because harmless noise keeps the rule firing past any hold H; no detector code; see docs/ml-evaluation.md "Hybrid detection". Earlier: chunk 16a: v2 retrained and selected on time to first flag; fast services paged in 0.5-4 s, false pages 78% -> 45%, but 1 req/s failures still never paged in 40 s and the pre-set bar was missed; v1 stays served; see docs/ml-evaluation.md v2 section) **Detection delay:** the model flags an outage 7-35 s after it starts; the rule needs 1-5 s (`ml/detection_delay.py`) | A page that arrives half a minute late is worse than a noisier early one. Per-row recall hid it. Retrain with a time-to-first-flag objective (or let the rule page early and the model confirm/suppress), cold-start rows and a wider range of request rates | **Deferred by owner decision (Chunk 12 close-out): do after Chunk 14, before ever enabling `DETECTOR_MODE=ml`** |
| 17 | [x] (chunk 16a: dataset options --interval-ms=50-800, --cold-start-share, --noise-scale, --message-variety; v2 trained on them) Training scenarios run at a lower request rate than the live simulator; model has not seen ~400 errors/min and relies on "rate vs own history", which needs a warm history | Distribution shift between dataset generator and live traffic (extends item 14) | Deferred with item 16 |
| 18 | [ ] ML service state is in-memory, single instance; restart means cold features | Detection is worst right after a restart; no replicas possible. Options: persist/rebuild state from Kafka on start, or move features to Redis | Chunk 13+ |
| 19 | [ ] Feedback (`feedback.verdict`) is stored but nothing retrains from it; the dashboard key is bundled in the page | Collecting labels is only useful once a retrain script reads them; real auth needed beyond a demo | Chunk 14 / later |
| 20 | [x] (CI job compose-smoke: fresh runner, docker compose up --build --wait, then scripts/compose-smoke.sh; first run healthy after 105 s, outage -> logs indexed -> incident, root cause guessed right) Docker stack never built from a clean machine/cache; CI docker job unrun until pushed | "One command works" is only claimed for this machine | Chunk 14 / first push |
| 21 | [ ] Several detector instances at once untested (window state is shared in Redis, but ordering across partitions is not verified) | Scaling the detector may change what the rule sees | Chunk 14 benchmark |
| 22 | [ ] Compose publishes infrastructure ports with no authentication, no resource limits, no TLS | Fine for a laptop, not for production | Documented limit |
| 23 | [ ] Docker recreate wiped old dev ES/Kafka data (no volumes for them); `logs.raw` partitions had to be raised by hand in an old volume | Surprising data loss in dev; add named volumes if retention matters | Optional |
| 24 | [ ] Port 8000 is occupied on the dev machine by an unknown process; ML service uses 8100, Zookeeper `ruok` needed whitelisting | Environment quirks to know when debugging | Documented |
| 25 | [ ] Benchmark results vary up to 10x between identical runs; one 2,000/s run stalled the producer and counted 200 duplicate docs | Numbers are only indicative; cause (3.9 GB Docker memory, GC?) not isolated; producer is not idempotent | Rerun on a bigger machine; enable idempotent producer |
| 26 | [x] (chunk 16b: start-up warm-up on a throwaway scorer + detector /healthz check; first predict 578 ms -> 21-62 ms; live TTFF measured, 20 outages: rule 0.8 s / 3.4 s, v1 5.2 s / 20.4 s, v2 3.0 s / 21.6 s median/p95; see docs/ml-serving.md) `DETECTOR_MODE=ml` probe was served by the rule fallback (ML first call exceeded 300 ms in the container; model flagged nothing on cold bursts) | The ML detector time-to-incident has not been measured; container warm-up needs a startup self-test call | With items 16-17 |
| 27 | [x] (chunk 18: docs/media/demo.gif + demo.mp4, final review below; live root-cause re-measure done in chunk 15, see item 10) Demo GIF/video, final review pass, live root-cause accuracy re-measure (item 10) not done | Remaining Phase 9 / 14 items | Next session |
| 28 | [~] (chunk 17: list now drops acknowledged/resolved incidents at once; API key still bundled) Dashboard incident list doesn't refresh after acknowledge/resolve; API key bundled in frontend | UX/auth gap | Later |
| 29 | [ ] API rate limit (300/min/IP) throttles pollers such as the probe tool | Load tools must poll slowly or raise `RATE_LIMIT_MAX` | Documented |
| 30 | [~] (chunk 17: UI part done, 13/13 browser checks in headless Edge: list, drawer, ML confidence, acknowledge, resolve, 409 across two tabs, feedback both ways, API-down error state, Retry, reconnect; found and fixed a stale dashboard image and a hard-coded "Connected"/"Live" indicator. ES bulk timings and 3-indexer benchmark still open) New dashboard buttons (acknowledge/resolve, feedback) and loading/error states were built and linted but never clicked in a browser; ES bulk timings and a 3-indexer benchmark not measured | UI behaviour unverified; benchmark incomplete | Next session |
| 31 | [x] (2026-12-10: incidents sample traces of their own error type; live overlapping 44/48 = 92%, one at a time 51/52, offline 76% / 90%; C1-C3 met; see section 8 and docs/root-cause.md) Overlapping outages (a second failure within the 60 s linking window) mix into one graph and wreck the ranking (live 3/8) | The realistic hard case is unsolved; needs an incident-grouping step before ranking | Future |
| 32 | [x] (52 runs, see item 10) Live root-cause check is only 7 runs | No usable confidence interval; rerun with 50+ runs | Future |
| 33 | [x] (2026-12-09: two causes found and fixed. 1: native libraries ran 12 threads per call; 2: full garbage collections re-scanned the ~120k start-up objects for seconds mid-request, fixed with gc.freeze(). 20 live outages: decisions without an ML answer 7.0% -> 0.1%, 148 -> 1 during outages, 0 breaker openings; defaults kept; see docs/ml-serving.md) Under full-stack load the ML call sometimes exceeds 300 ms three times in a row and the breaker gives the rule 10 s (61-148 errors per 20-outage run); service alone: p99 82 ms | ML answers are missing exactly during busy outages | Tune `ML_TIMEOUT_MS`/breaker on a bigger machine |
| 34 | [ ] `docker compose up -d` reuses stale images; restarting only the detector resets `ml` to the shell's `MODEL_VERSION` | Both bit during chunk 17/16b; documented in docs/docker.md | Documented |


---

## 4c. Closing plan: chunks 15–18 (FROZEN 2026-12-08)

Scope is fixed: no new features beyond what is listed here. Order: 15 → 16a → 16b + 17 (one Docker session) → 18.
Each chunk ends green (lint + tests) and with one commit. Docker is needed only where marked.

### Chunk 15: commit the live root-cause work  *(XS, no Docker)*
1. `npm run lint` in `backend/` and fix anything it reports in `scripts/liveRootCause.js`.
2. Add `"eval:root-cause:live": "node scripts/liveRootCause.js"` to `backend/package.json`.
3. README: one sentence in the feature table/limitations: live check 6/7 with quiet gaps, 3/8 when outages overlap, link to `docs/root-cause.md`.
4. Commit (`IMPROVEMENT_PLAN.md`, `docs/root-cause.md`, `liveRootCause.js`, `package.json`, `readme.md`).
- **Done when:** lint and `npm test` pass and the commit exists.

### Chunk 16a: ML detection delay, offline  *(L, no Docker; items 16, 17)*
1. **Measure first.** Turn `ml/detection_delay.py` into a reusable metric (`ml/ttff.py`):
   - *Synthetic grid:* warm-up {0, 10, 60, 300 s} × request rate {1, 7, 20 req/s} × error rate {100%, 30%}.
   - *Scenario TTFF:* for every incident scenario in val/test, the seconds from the event start to the first flagged row (or "missed").
   - *False-page rate:* the share of noise scenarios with at least one flag.
   - Record the v1 model and the rule on all three. That is the baseline table.
2. **Data.** Extend `simulator/scenarios.js` / `dataset.js`:
   - Per-scenario `intervalMs` drawn from a wide range (about 50–800 ms, so up to the live ~400 errors/min).
   - **Cold-start** scenarios: the event starts 0–30 s after the service's first log (the `durationMs ≥ 420 s` warm-up rule gets a cold-start exception).
   - Regenerate with the same scenario-level splits (seed 1, plus seed 2 for the fresh-seed check).
3. **Features** (`features.py`, `SCHEMA_VERSION` bump): add short-window absolute features that work without history (error count and error share over 5 s and 10 s, seconds since the service's first log, a "history is cold" flag). Keep the no-future-leakage tests; add tests for the new features. Re-run the Node/Python normaliser golden test.
4. **Training** (`train.py`): weight the first N seconds of every incident's rows up, and select model + threshold on validation by **TTFF p95 subject to a false-page-rate and row-precision cap**, not by row precision alone. Save as `model-v2` (v1 kept for comparison).
5. **Report:** `docs/ml-evaluation.md` gets a v1 vs v2 vs rule table: TTFF median/p95 on the grid and on test scenarios, false-page rate, row precision/recall.
- **Success (decided now, not after seeing results):** on the test split and grid, v2's TTFF median ≤ rule + 3 s and p95 ≤ 10 s, with a false-page rate on noise scenarios at most half the rule's, and row precision ≥ 0.85.
- **Stop rule:** at most 2 retrain iterations after the first v2. If it misses the bar, keep v1 serving, write the measured limit into `docs/ml-evaluation.md` and the README, and go on to 16b anyway (warm-up and the live measurement are worth having).

> **Status (16a, 2026-12-09):** done, bar **not met** (3 training rounds, the stop rule's limit). v2 beats v1 on every page-level measure but not the rule on p95 / low-rate services. v1 stays served; 16b goes ahead with v1.

### Chunk 16b: ML serving warm-up + live shadow re-run  *(M, **Docker ON**; item 26)*
1. ML service: in `lifespan`, score a synthetic batch through a **throwaway** scorer state (no leak into real per-service state), then mark ready. `/healthz` returns 503 until the warm-up is done, so compose `depends_on: service_healthy` holds the detector back.
2. Detector: one warm-up `/predict` call at startup (not counted, not acted on), logged with its latency.
3. Tests: Python, warm-up does not change live state; Node, the startup call failing does not stop the detector.
4. Serve v2 if 16a passed, else v1. Rebuild `ml` + `detector`.
5. Live run, `DETECTOR_MODE=shadow`: break each breakable service (simulator chaos) at least 5 times; record rule vs ML time-to-first-flag, ML timeout/fallback count, first-call latency. Then a short `DETECTOR_MODE=ml` run to confirm incidents are opened by ML, not by the fallback.
6. `docs/ml-serving.md` gets the live table. The **default `DETECTOR_MODE` changes only if the live numbers meet the 16a bar**; otherwise it stays `rule` and the README says why.
- Tick items 16, 17, 26 (`[x]` or `[~]` with the measured limit).

> **Status (16b, 2026-12-09):** done. Warm-up fixed (first call 578 -> 21-62 ms); live TTFF measured for v1 and v2 (neither near the rule); defaults unchanged.

### Chunk 17: browser check of the dashboard  *(S, **Docker ON**, same session as 16b; item 30)*
I drive the dashboard with a headless Playwright script kept in the scratchpad (not committed), taking screenshots of each step:
1. Incident list loads; open an incident drawer; ML confidence shows (shadow mode on).
2. Acknowledge → status changes, a second click gets the 409 message; Resolve likewise.
3. False alarm / Real incident feedback → stored (checked through the API).
4. Error states: stop the API container → each panel shows its error state, not a blank or a crash; start it again → it recovers.
5. Fix small bugs found (include item 28, "list doesn't refresh after acknowledge/resolve", if it is a few lines). Anything bigger becomes a new open item, not a fix.
6. You then click the same five steps yourself (about 5 minutes) to confirm by eye.
- Tick item 30 (UI part). ES bulk timings / 3-indexer benchmark stay open unless time is left.

> **Status (17, 2026-12-09):** done, 13/13 checks. Fixed: stale dashboard image (rebuilt), list refresh (item 28), real connection indicator. Item 30's benchmark part stays open.

### Chunk 18: final polish  *(M, **Docker ON**; items 27, Phase 9)*
1. **Demo:** a 60–90 s recording (Playwright video of the dashboard with a scripted chaos run: an incident appears, the graph shows the root cause, ML confidence shown), converted to GIF with ffmpeg, saved under `docs/media/`, linked in the README. If ffmpeg isn't installed, commit the `.webm` and link it.
2. **README numbers:** ML (v2 or v1 + the measured limit), live detection delay, live root-cause 6/7, benchmark headline. Every number links to the doc it comes from.
3. **Final review pass** against section 1 goals and Phases 1–9: a short table (goal, met / partial / not, evidence) at the end of this file; open items 4b updated with honest statuses.
4. Lint + all tests (backend, simulator, ml) green; one commit.

> **Status (18, 2026-12-09):** done. Demo recorded (64 s; `ML_TIMEOUT_MS=2000` during recording, see README), README checked line by line (8 stale claims fixed), final review below.

### What stays out of scope
Items 7, 18, 19, 21, 22, 25 (documented limits, not fixed here). Items 31 and 32 were listed here too and were done later (32 on 2026-12-09, 31 in section 8).

## 5. Expected score impact

| After | Estimated score | Main reason |
|-------|-----------------|-------------|
| Today | 58 | Working slice, shallow engineering |
| Chunks 1–3 | ~68 | Honest docs, tests, CI, real bug fixes |
| Chunks 4–6 | ~73 | Robust pipeline, real scalability |
| Chunks 7–9 | ~78 | Defensible root cause, hardening |
| Chunks 10–12 | ~84 | ML classifier with honest evaluation |
| Chunks 13–14 | ~88 | One-command run, measured numbers, polish |

The ML feature only adds value if its evaluation is honest (held-out scenarios, a rule baseline, documented limits). A flashy model with inflated metrics scores *lower* with a careful reviewer than no model at all.

---

## 6. Final review (Chunk 18, 2026-12-09)

Each goal from section 1 against what the repository shows today. "Met" means the evidence is in the repo and was checked in this review; where a goal is met only in part, the gap is named.

| Goal | Verdict | Evidence | Gap |
|---|---|---|---|
| G1 Truthful docs | **Met** | README re-read against the code in Chunk 18; 8 stale statements fixed (in-memory detector state, unverified partitions/SIGTERM, missing dashboard buttons, static "Connected", test coverage, no demo, duplicate bullet, roadmap). Every number links to the doc it comes from | Docs describe a simulator; nothing is measured on real production logs |
| G2 Correctness under concurrency and failure | **Met** | Atomic dedup (`SET NX EX`) with a concurrent-duplicate test; stable fingerprints; state machine with 409 on races (also clicked in a browser across two tabs, Chunk 17); create-then-notify order | A recurrence that arrives while the first alert is being saved only bumps the Redis counter |
| G3 Defensible root cause | **Met** (updated 2026-12-10) | Topology-aware, time-bounded linking; ranked candidates with confidence and reasons; offline 90% top-1 over 200 runs vs 25.5% baseline; live 51/52 one at a time; overlapping outages live 44/48 (item 31); limits in docs/root-cause.md | Three or more simultaneous failures untested; simulator data only |
| G4 Robust, scalable pipeline | **Met** | Three processes; bulk + idempotent ids + DLQ + retry/backoff; 70 s ES outage with 0 lost offsets; 3 indexers on 3 partitions; SIGTERM clean in containers | Several detectors at once untested (21); no DLQ replay tooling; pub/sub drops live events during API restarts |
| G5 ML classifier beats the rule, measured honestly | **Partly met** | Beats the rule on precision and false pages: row precision 0.98 vs 0.54, harmless scenarios paged 45% vs 92.5% (v2, synthetic test). Honest measurement: held-out by scenario, rule baselines, a time-to-first-flag metric added when row metrics hid the delay, a pre-set bar reported as missed | Loses on time to first flag: live median 3.0 s (v2) / 5.2 s (v1) vs ~1 s for the rule; never pages a 1 request/s failure within 40 s. Not the default detector. All data synthetic |
| G6 Tests + CI | **Met** | 463 automated tests (backend 365, simulator 38, ML 60); CI runs lint, tests, Docker builds and an end-to-end smoke test of the whole stack on a fresh runner (item 20) | The smoke test is one scenario, not an integration-test suite; no automated UI tests |
| G7 Hardening | **Met** | Central config with fail-fast validation; input validation; pagination with caps; API key on mutations; rate limiting; security headers; `/healthz` and `/readyz`; Mongo indexes; ES retention policy | Hand-written instead of zod/helmet (item 9, optional); one shared key bundled in the dashboard; per-process rate limiter (item 7) |
| G8 Measured performance | **Partly met** | docs/benchmarks.md: ~1,000 logs/s sustained, p50 ~200 ms to dashboard, ~100 ms burst-to-incident, machine spec recorded; live ML latency and TTFF (docs/ml-serving.md) | One laptop with 3.9 GB for Docker; up to 10x variance and one stalled run (25); ES bulk timings and a 3-indexer throughput run not measured (30) |

**Phases:** 1–9 all delivered (chunks 1–18). Items left open are listed in section 4b with their reasons; none of them is hidden in the README.

**Overall:** the project now does what its README says and says what it does not do. Its two weakest claims are the ML classifier (more precise than the rule, but slower to page, so not the default) and root-cause ranking when outages overlap. Both are documented as limits with measurements, which was the point of the plan ("a flashy model with inflated metrics scores lower ... than no model at all").


---

## 7. Hybrid detection plan (FROZEN 2026-12-09)

**Why.** The rule pages fast but pages for most harmless bursts (92.5% of noise scenarios in the simulator). The model pages
far less for noise (45%, v2) but is unsure in the first seconds of a real outage, so it pages late (live median 3–7 s vs ~1 s).
Hybrid tries to keep the rule's speed and the model's precision.

**Design.** The rule decides *that* something is wrong; the model only decides whether to *wait*, and the wait is capped.
When the rule fires for a service:

1. **Model unavailable** (timeout, breaker open, error) → page now. Fail open: hybrid is never less safe than the rule.
2. **Model probability ≥ τ** ("not clearly noise") → page now.
3. **Probability < τ** → **hold**: no page yet. Each new error of that service is scored again. Page as soon as one scores ≥ τ,
   or as soon as the rule has kept firing for **H seconds** since the hold began (escalation). If the rule stops firing
   first, the burst ends without a page (counted as suppressed).

Worst-case extra delay compared with the rule is **H**, by construction. Known weakness, accepted up front: a service that
is *always* noisy keeps the rule firing, so it escalates after H and still pages. The hold catches short bursts and deploy
spikes, not chronic noise.

**Chosen on data, not by hand.** τ, H and which model (v1 or v2) are picked on the **validation** split only: τ from a
grid of probabilities, H from {10, 15, 20, 30, 45, 60} s. The test split, the synthetic grid and the fresh seed are scored once.

**Bar (fixed now, before any result):**

| # | Criterion | Where |
|---|---|---|
| B1 | Pages stay fast: median time to first page ≤ rule + 1 s; p95 ≤ rule's p95 + 5 s; no outage the rule pages goes unpaged | test split and grid |
| B2 | Fewer false pages: false-page rate ≤ 0.6 × the rule's (at least a 40% cut) | test split and fresh seed 2 |
| B3 | Live: over 20 outages, median time to first page ≤ rule + 1 s with none missed; over 20 min of outage-free traffic, hybrid opens ≤ 0.6 × the incidents the rule opens | running Docker stack |

**Stop rules.** H1 is a gate: if no (model, τ, H) passes B1 and B2, stop there, document the result, and write no
detector code. If H3 misses B3, the code stays (off by default) and the result is documented. The default detector changes
from `rule` to `hybrid` only if B1–B3 all pass, **and with the owner's OK**.

### Chunk H1: simulate hybrid offline (no Docker, ~1.5 h)
1. `ml/ttff.py`: `hybrid_flags(rows, probability, τ, H)`. Per-service hold state with exactly the semantics above. Tests on
   hand-made sequences: page now, hold then confirm, hold then escalate after H, hold then the burst ends, services isolated.
2. Select (model, τ, H) on validation: lowest false-page rate subject to B1 measured on validation.
3. Score test, grid and fresh seed once, against the rule, v1 and v2 alone. Report in `docs/ml-evaluation.md`. **Go / no-go.**

### Chunk H2: the detector mode (no Docker, ~1.5 h; only on "go")
1. `DETECTOR_MODE=hybrid`, with `HYBRID_MIN_PROB` (τ) and `HYBRID_HOLD_MS` (H) settings, passed through compose.
2. Hold state per service in memory. A restart forgets a hold, which can only make a page *earlier*: the safe direction. Documented.
3. The incident records how it was paged: `confirmed` (model agreed), `escalated` (held H s, burst continued) or
   `ml_unavailable`, plus how long it was held. The drawer shows this in plain words.
4. Scoreboard counters: held, suppressed, escalated. Shadow and hybrid modes log both the rule's and hybrid's decision
   per error at debug level, so one live run measures both.
5. Tests for every path, fail-open, H expiry, hold reset, per-service isolation, and a **parity test**: the same event sequence
   through the JavaScript detector and the Python simulation must give identical pages, so H1's numbers hold for the real code.

### Chunk H3: live check (Docker ON, ~1 h; only on "go")
1. Detector in `hybrid` mode with the chosen model, τ and H.
2. 20 outages (as in 16b): time to first page for rule vs hybrid, both read from the same run's decision log.
3. 20 minutes of outage-free traffic: incidents the rule would open vs incidents hybrid opened.
4. Check B3, update docs, README and plan; open the PR. Ask the owner about the default only if everything passes.

**Out of scope:** retraining the model for this role, grouping errors by type, making hybrid the default without the
owner's OK.

---

## 8. Last scope: items 8, 31 and 16 (FROZEN 2026-12-10)

The project ends after these three. Order: **8 → 16 (section 7: H1, then H2 + H3 only on "go") → 31**. Then the two stale
doc lines (section 4c's out-of-scope list still names item 32; `docs/benchmarks.md` says ML latency in Docker was never
measured), CI green on `master`, tag `v1.0`. Nothing else is added.

### Item 8: event-time detector window  *(1 session; a short live check needs Docker)*

**Problem.** The window is scored by *processing* time. After the detector was down, the backlog is read in seconds, so
errors spread over minutes look like one burst and page; an outage that is long over pages as if it were happening now.

**Design.**
1. A log's window time is its own `timestamp`. A missing or unparseable timestamp falls back to processing time (counted).
   A timestamp in the future is clamped to processing time + `DETECTOR_MAX_FUTURE_SKEW_MS` (default 5 s), so one bad
   clock cannot push the window ahead and silence a service.
2. Each service's window ends at its **high-water mark**, the latest event time seen for that service. Errors that arrive
   out of order but inside the window count. An error older than the high-water mark minus the window is **late**: it
   is not added, never fires the rule, and is counted (`stats.late`).
3. **Stale alerts are not paged.** If the error that would fire is older than `DETECTOR_MAX_ALERT_AGE_MS` (default
   5 min) at processing time, no alert is raised in any mode; it is counted (`stats.stale`) and logged once per service.
   Catching up on a backlog therefore never pages for an outage that is over; one still going pages as soon as the
   detector reaches its current logs.
4. Redis keeps one sorted set per service scored by event time; add, high-water mark, prune and read happen in one Lua
   script, so it stays atomic across detector instances. Redelivery stays idempotent (same member, same score).
5. Grouping errors by type (the other half of item 8) is **out of scope**: it changes what an incident is and what the
   model sees.

**Done when:** unit tests cover in-order, out-of-order, late, future-clamped and missing timestamps, the stale-alert
cut-off and both stores; lint and all tests green. **Live (Docker):** with the simulator running in normal mode, stop
the detector for 3 minutes and start it again: no incident is opened while it drains the backlog (before the fix this
is the case the README warns about), and a chaos outage started after the restart still pages within the usual 1–5 s.

> **Status (item 8, 2026-12-10):** done. 401 backend tests; offline root cause unchanged (177/200). The alert's
> timestamp (incident first/last seen) is now the error's event time too. **Live** (Docker, simulator normal mode at
> 300 ms, detector stopped then started; "pages" = new incidents + recurrences in Mongo; old = image built from `master`):
>
> | Down for | Detector | Pages, 45 s live (control) | Pages, 45 s after restart | Incidents opened after restart | Old-error skips logged |
> |---|---|---|---|---|---|
> | 3 min | old | 13 | 85 | 10 (5 services, 3 that never page live) | n/a |
> | 3 min | new | 22 | 90 | 0 | 0 (all errors < 5 min old) |
> | 7 min | old | 12 | 241 | 0 (all fingerprints already open) | n/a |
> | 7 min | new | 15 | 135 | 0 | 4 (one per service) |
>
> Reading: a detector that never stopped would have fired about control rate × event time covered (new, 7 min:
> 5 min + 45 s ≈ 115; old: 7 min + 45 s ≈ 125). New stays close to that; old fires about twice as many after 7 min and,
> after 3 min, opened 10 incidents nobody would have got live. Pages during the catch-up do not drop to zero, because
> this simulator's background noise crosses the rule's threshold on its own (the 92.5% problem item 16 addresses).
> A chaos outage on payment-service right after the restart paged in 0.43 s. One run per cell: indicative, not a
> distribution.

> **Status (item 16 / chunk H1, 2026-12-10): NO-GO.** 180 settings (v1/v2 × τ × H) simulated, chosen on validation
> (v2, τ 0.3, H 10 s), scored once: B1 met on test (median 0.5 s, p95 30.8 s, none missed) but not on the grid (one cell
> never paged, median 3.0 vs 1.6 s); B2 not met (92.5% test, 100% fresh seed; the best of all 180 on validation was 88%).
> Per the stop rule H2 and H3 are not done and the detector is unchanged. Details: docs/ml-evaluation.md, "Hybrid detection".

### Item 31: overlapping outages  *(about 2 sessions, Docker for the live check)*

**Problem.** Two outages within the 60 s linking window end up in one graph, and ranking picks one root for both
(live 3/8).

**Design (scope).** A grouping step before ranking: split one connected graph into separate outage groups, using the
dependency direction and when each incident opened, then rank root candidates inside each group. Retuning the ranking
weights is out of scope.

**Bar (fixed now):**
| # | Criterion |
|---|---|
| C1 | Live, 20+ overlapping outage pairs: each outage's incident graph names its own injected root in ≥ 75% of outages (from 3/8 = 38%) |
| C2 | Live, one outage at a time: no regression (≥ 50 of 52, rerun with the same script) |
| C3 | Offline harness (`npm run eval:root-cause`): top-1 not below 88.5% |

**Stop rule:** at most 2 design attempts. If C1–C3 are not all met, keep the code only if it does no harm (C2, C3 hold)
and is off by default; document the measured result and stop.

> **Status (item 31, 2026-12-10): done, C1-C3 met.** Fix: an incident's sampled traces (its root-cause evidence) come
> from errors of its own type, not the last 5 errors of its service. C1 live overlapping 44/48 (92%, CI 80-97%); C2 live
> one at a time 51/52; C3 offline 180/200 (90.0%). Offline overlapping 179/400 -> 304/400. **Deviation from the frozen
> design:** the planned grouping step (rank only the opened incident's causal ancestry) was built first, gave no gain
> once the evidence was fixed, and was removed; one design attempt in total. Details: docs/root-cause.md.
>
> **Closing (after items 8, 16, 31):** fix the two stale doc lines, CI green on `master`, tag `v1.0`.
