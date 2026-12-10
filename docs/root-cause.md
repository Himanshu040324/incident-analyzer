# Root-cause analysis: how it works and where it is wrong

The dashboard's graph answers "which incident probably started this?". It is a
**ranked guess from timing and a dependency map. It is not proof of causation.**

## 1. Inputs

| Input | Where it comes from |
|-------|---------------------|
| Service dependency map | `topology.json` (`A dependsOn B` = A calls B). Shared with the simulator. |
| Incidents | Opened by the detector: more than `ERROR_THRESHOLD` errors from one service within `WINDOW_MS`. Each stores up to 5 sampled traces and when each failed, taken from errors of the same type as the one that opened it (normalised message; item 31). |
| Error logs per trace | Elasticsearch, `ERROR`/`CRITICAL` only. |

## 2. Step 1 — linking (`backend/src/causalCore.js`)

An edge `cause -> effect` between two incidents is stored only if **all** hold:

1. The effect's service really depends (transitively) on the cause's service.
2. In a shared trace, the dependency logged an error **strictly before** the effect's service did, within `CAUSAL_TRACE_WINDOW_MS` (30 s).
3. The cause incident was active within `CAUSAL_INCIDENT_WINDOW_MS` (60 s) of that error.
4. No closer cause explains it (transitive reduction: with `A -> B -> C`, `A -> C` is dropped).

Linking runs a few seconds after an incident opens (so its logs are searchable), in both
directions, and is idempotent, so arrival order does not matter.

## 3. Step 2 — ranking (`backend/src/rootCause.js`)

The API (`GET /api/incidents/:id/graph`) collects the connected group around the incident
(breadth-first, each incident expanded once, at most `CAUSAL_GRAPH_MAX_NODES` = 50; `truncated: true` if capped).

**Candidates** are incidents with no incoming *strong* link. A link is strong when it is backed by
at least half of the effect incident's sampled traces; one coincidental trace should not make a
whole incident "caused". Weak links stay drawn (with `support`) but neither disqualify nor credit a
candidate. If every link is weak they are used anyway and the reasons say so. If every incident
has an incoming link (a cycle), all of them compete.

Each candidate gets three signals in 0..1:

| Signal | Weight | Meaning |
|--------|--------|---------|
| coverage | 0.4 | Share of the group's traces explained by links downstream of it |
| depth | 0.3 | How far down the dependency chain its service is, relative to the other incidents here (calls the least = 1) |
| earliest | 0.3 | How early it opened within the group (first = 1) |

`score` is the weighted sum. `confidence` is the candidate's **share of all candidates' scores**:
one candidate reads 1.0, two equal ones read 0.5 each. It expresses "how decisive is the
ranking", not a calibrated probability. The weights are hand-chosen, not fitted.

Response shape:

```json
{
  "rootId": "…", "truncated": false,
  "nodes": [{ "id", "service", "errorType", "severity", "status", "count", "firstSeenAt", "sampledTraces" }],
  "edges": [{ "source", "target", "traceId", "traces": 3, "support": 0.6, "delayMs": 420 }],
  "rootCandidates": [{ "incidentId", "service", "score", "confidence",
                       "signals": { "coverage", "depth", "earliest" }, "reasons": ["…"] }]
}
```

An incident with no links has `rootCandidates: []` and `rootId` = itself: nothing to attribute.

## 4. Measured accuracy

`npm run eval:root-cause -- --runs=50 --seed=N` (in `backend/`) runs the real detector window,
fingerprinting, linker and ranker over simulator traffic in virtual time with in-memory stores.
Each run breaks one service that others call; a run is correct if the top candidate of the graph
opened from the most downstream incident is that service.

| Seed | Correct top-1 | Baseline: earliest incident wins |
|------|---------------|----------------------------------|
| 1 (used while tuning) | 42/50 (84%) | 12/50 (24%) |
| 2 | 45/50 (90%) | 18/50 (36%) |
| 3 | 43/50 (86%) | 5/50 (10%) |
| 4 | 47/50 (94%) | 16/50 (32%) |
| **All 200** | **177/200 (88.5%)** | 51/200 (25.5%) |

Seeds 2–4 were not looked at while tuning: 135/150 (90%).

What the harness found while being built: the depth signal was inverted (rewarded callers over
dependencies), and without the link-support rule one coincidental trace made baseline-noise
incidents "explain" real ones (76% -> 84% on seed 1).

## 5. Limitations (read before trusting it)

- **Correlation, not causation.** "A erred before B in the same trace, and B calls A" is evidence, not proof.
- **Noise looks like signal.** A normal error burst in a dependency (5% baseline errors on busy services trips the detector) can be linked as the cause of an unrelated real failure. Most remaining misses are this. Separating noise from real incidents is the job of the ML classifier planned in Phase 7.
- **Two real failures at once** are merged into one group; only one is ranked first.
- **Sampled evidence.** Only the last 5 traces of an incident are kept, so support is coarse (steps of 20%).
- **The map must be right.** A missing or wrong `dependsOn` silently removes or invents causes. Services outside the map are never linked.
- **Clocks.** Ordering uses each log's own timestamp; skew between hosts of more than a few ms can flip the order of near-simultaneous errors.
- **Simulator-only accuracy.** The numbers above come from simulator traffic, whose failures follow the topology by construction. Real systems have retries, async calls and partial failures. Expect lower.
- **Hand-set weights and thresholds** (0.4/0.3/0.3, 50% support, 30 s/60 s windows) were not learned from real incidents.

## Live check against the running stack (Phase 9)

`backend/scripts/liveRootCause.js` (`npm run eval:root-cause:live`) breaks one service with the simulator against the **Docker stack** (real Kafka, indexer, detector, Mongo, API), waits for the links, then scores the graph of the most downstream involved incident exactly like `evalRootCause.js`. The detector was started with short dedup/idle settings (`DEDUP_TTL_SECONDS=5`, `INCIDENT_IDLE_CLOSE_MS=20000`, `INCIDENT_IDLE_SWEEP_MS=5000`) so one run does not leak into the next.

| Attempt | Result | Notes |
|---|---|---|
| Runs back to back (about 10 s apart) | 3 / 8 | **Not a valid ranking measure.** Each run's incidents were still inside the 60 s linking window of the next, so graphs mixed two outages. It does show how badly overlapping incidents hurt. |
| 75 s quiet gap between runs | **6 / 7** (86%) | Run 0 was wrong (leftover incidents from the previous attempt were still linkable); runs 1–6 were all correct. The script then died on run 8 with a transient `fetch failed` and was not re-run (the retry in the script was added afterwards). |

7 runs was too few for a percentage you could quote (95% interval roughly 49–97%), so the check was repeated at scale.

### 52 live outages (2026-12-09)

Same script and settings, 52 outages: each of the 4 services that others depend on broken 13 times, 25 s each, with 75 s of
quiet between them and 90 s of quiet before the first. The paged incident was the API gateway's in every run (the most
downstream service involved); each run opened 4–16 incidents. Raw results: `docs/benchmark-data/live-root-cause-52.jsonl`.

| Broken service | Correct |
|---|---|
| payment-service | 13 / 13 |
| order-service | 13 / 13 |
| delivery-service | 13 / 13 |
| auth-service | 13 / 13 |
| **All** | **52 / 52 = 100%** (95% Wilson interval **93–100%**) |

**How to read it.** This is the clean case: one failure at a time, separated in time, failures that follow the topology by
construction, through the real pipeline (Kafka, indexer, detector, Mongo, API) with real clocks. It is higher than the offline
figure (88.5%) because the offline harness's main failure mode, a routine error burst in a dependency outranking the real cause,
did not occur in these 52 runs; it can, so 88.5% remains the more cautious number. What this does **not** cover: overlapping
outages (live 3/8 above, item 31), failures that do not follow the call graph (retries, async work, partial degradation), and
services missing from `topology.json`.

## Overlapping outages (item 31, 2026-12-10)

**Problem.** Two outages within the 60 s linking window were ranked wrong most of the time (live 3/8, offline 44.8%).

**Cause.** An incident kept the last 5 errors of its *service* as evidence, whatever their message. An
"Upstream payment-service failed" incident that opened while order-service was also logging routine errors
sampled mostly those, so its link to payment-service was weak (below `MIN_LINK_SUPPORT`) and it counted as a root
itself. With two outages at once, every service's window holds more unrelated errors, so this became the common case.

**Fix.** `buildAlert` samples traces of the same normalised message as the error that fired (all entries if none
match). The detector window still counts every error of the service, so paging is unchanged.

**Tried and dropped.** Ranking only the opened incident's causal ancestry (what it is linked from, recursively)
instead of the whole connected graph. Alone it barely helped (44.8% → 48% overlapping) and cost single-outage
accuracy (88.5% → 82.5%); together with the evidence fix it gave exactly the same results as the fix alone, so the
simpler change was kept.

**Measured.** An outage counts as correct when the graph of the most downstream incident it opened ranks its own root
first; an incident belongs to the outage more than half of its sampled traces carried; an outage that opened no
incident of its own counts as wrong.

| | Before | After | Bar (fixed before the work) |
|---|---|---|---|
| Offline, overlapping (`npm run eval:root-cause -- --overlap`, 4 seeds × 50 runs × 2 outages) | 179/400 (44.8%) | **304/400 (76.0%)** | – |
| Offline, one outage (4 seeds × 50) | 177/200 (88.5%) | **180/200 (90.0%)** | C3: not below 88.5% ✓ |
| Live, overlapping (`npm run eval:root-cause:live-overlap`, 24 pairs, all 12 ordered service pairs twice, second outage 5–40 s after the first) | 3/8 (older, looser method) | **44/48 (92%, 95% CI 80–97%)** | C1: ≥ 75% ✓ |
| Live, one outage at a time (`npm run eval:root-cause:live`, 52 runs) | 52/52 | **51/52 (98%, CI 90–100%)** | C2: ≥ 50/52 ✓ |

Live overlapping by broken service: auth 12/12, payment 11/12 (opened no incident of its own once), delivery 11/12
(blamed on payment once), order 10/12 (blamed on auth and on delivery once each). The live single-outage miss was a
payment-service outage ranked as delivery-service. Raw data: `docs/benchmark-data/live-overlap-24.jsonl`,
`docs/benchmark-data/live-root-cause-52-after-item31.jsonl`.

Live scores higher than offline mainly because live almost every outage opened an incident of its own (47 of 48);
offline 71 of 400 did not (their errors joined incidents that were already open), and those count as wrong. The
offline numbers stay the cautious ones. Still not covered: three or more simultaneous failures, failures that do not
follow the call graph, and services missing from `topology.json`.
