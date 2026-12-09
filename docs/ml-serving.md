# ML serving and detector integration (Phase 7d)

## Architecture

```
Kafka logs.raw ─► detector (Node) ──► Redis window ──► rule decision (>5 errors / 60 s)
                      │
                      └─ every log ─► POST /predict ─► ml/serving (FastAPI, in-memory FeatureExtractor + model-v1)
                                          │                       └─ probability, label, topFeatures
                                          ▼
                       DETECTOR_MODE decides what to do with the answer
```

`DETECTOR_MODE` (backend `.env`):

| Mode | Who decides | What else happens |
|---|---|---|
| `rule` (default) | the threshold rule | The ML service is never called. |
| `shadow` | the threshold rule | Each error is also scored. Rule vs model is counted in Redis (`detector:decisions`, read by `GET /api/analytics/detector`) and disagreements are logged. The alert carries the model's explanation. |
| `ml` | the model | If the service is down, slow, returns a malformed reply or the feature schema differs, the rule decides for that log. |

## Why FastAPI and not ONNX

The 23 features come from a stateful stream (per-service histories over 30 s to 1 h, per-trace and system-wide counts), not from the Redis window the detector already keeps. Re-implementing that in Node would create a second copy of the feature code that can drift from training. The service runs the *same* `features.py` that built the training data, so training and serving cannot disagree about a feature. The cost: a second runtime, and state inside the service (below). The ONNX route would still need the Node port of the features, so it removes one hop but not the harder problem.

## Contract

`POST /predict` `{"featureSchemaVersion": 1, "logs": [{service, level, message, timestamp, traceId}, …]}` → `{"modelVersion", "predictions": [null | {probability, label, threshold, modelVersion, topFeatures}, …]}`, one entry per log, `null` for non-errors.

- **All levels are sent.** The features need traffic and WARN counts. The detector buffers non-error logs (max 500) and sends them with the next error, so there is about one request per error, not per log.
- **Schema safety:** the service refuses to start if the model's `featureSchemaVersion` or feature list differs from `features.py`; a caller that sends a different `featureSchemaVersion` gets HTTP 409, which the detector treats as "model unavailable" and logs as an error.
- **`topFeatures`** (only for flagged errors): for each feature, put it back to its "normal" value (median over non-incident training rows, stored in `model-v1.json`) and see how far the probability drops; the three biggest drops are reported. This is a what-if explanation of one prediction, not a causal claim.
- **Failure handling in the detector:** timeout `ML_TIMEOUT_MS` (300), circuit breaker after `ML_BREAKER_FAILURES` (3) consecutive failures for `ML_BREAKER_COOLDOWN_MS` (10 s). While open the service isn't called at all.

## Running it

```
cd ml
.venv/Scripts/python -m uvicorn serving.app:app --host 127.0.0.1 --port 8100
# backend/.env: DETECTOR_MODE=shadow  ML_SERVICE_URL=http://127.0.0.1:8100
```

Use `127.0.0.1`, not `localhost`: on the development machine `localhost` resolved to IPv6 first and cost ~200 ms per request, more than the whole timeout budget. (First live shadow run: the breaker opened because of exactly that. Warm latency with `127.0.0.1` is about 10 ms.)

`python check_parity.py` replays a dataset split through the HTTP path and compares with the offline pipeline: 40 test scenarios, 17,077 error rows, max probability difference 0.00005 (rounding), 0 decisions changed.

## Limits you should know about

1. **State lives in memory in one process.** A restart forgets all history, so the rate features are cold again (see the detection-delay table: cold start is the worst case). Do not run replicas behind a load balancer; each would see a fraction of the stream.
2. **Out-of-order logs** (a few ms of skew between Kafka partitions) are clamped to the newest timestamp seen. With a single partition (today) this never triggers.
3. **A failed request drops the buffered context logs.** Features for the next few minutes are then slightly off.
4. **Feedback is collected, not used.** "False alarm" / "Real incident" are stored on the incident (`feedback`); nothing retrains from them yet.
5. **The dashboard API key is bundled into the page** (`VITE_API_KEY`). It keeps casual callers out; it is not user authentication.

## What the first live shadow run showed (read this before enabling `ml`)

Run: simulator with chaos on `payment-service` (40 s, 150 ms between requests), detector in `shadow`, model v1.

| | Count |
|---|---|
| Errors seen | 657 |
| Both flag | 197 |
| Rule only | 427 |
| Model only | 0 |
| Model unavailable | 6 (start-up) |

The rule flags 95 % of the errors; the model flags 30 %. The model is not "more precise here": most of the chaos errors it declined to flag were real, because the model **detects an outage much later than the rule**. A synthetic probe isolates this (healthy traffic, then every request fails for 40 s; now the grid in `ml/ttff.py`):

| Warm-up | Requests/s | Model flags after | Rule flags after |
|---|---|---|---|
| 60 s | 1.0 | 33 s | 5 s |
| 60 s | 6.7 | 35 s | 0.8 s |
| 300 s | 1.0 | 17 s | 5 s |
| 300 s | 6.7 | 7 s | 0.8 s |

Two causes, both visible in the features: the "rate vs the service's own history" signal needs history to be meaningful (the baseline includes the outage itself within a minute), and the training scenarios have a lower request rate than the live simulator, so the model has not seen 400 errors a minute. The per-row recall of 0.99 in `docs/ml-evaluation.md` counts every row of a burst, so it hides that the *first* flagged row comes late. **Not fixed in this chunk.** Until it is (follow-up items 16–17 in the plan), keep `DETECTOR_MODE=rule`, or use `shadow` only to gather data; `ml` mode would delay real pages.

**Update (Chunk 16a):** a retrained `model-v2` (wider request rates, cold starts, quiet backgrounds, cold-start features, selected on time to first flag) pages fast services within 0.5–4 s and cuts false pages from 78% to 45% of noise scenarios, but still never pages a service failing at 1 request/s within 40 s and misses the bar set in advance. `v1` remains the served model. Details: [ml-evaluation.md, v2 section](ml-evaluation.md#v2-time-to-first-flag-chunk-16a-2026-12-09).

## Warm-up and the live re-run (Chunk 16b, 2026-12-09)

**Warm-up.** In a fresh container the first `/predict` took ~580 ms (sklearn and pandas initialise lazily), so the
detector's 300 ms timeout made the rule answer the first requests (item 26). Now:

- the service scores a synthetic burst on a **throwaway scorer** during start-up (`Scorer.warm_up`), before it accepts
  connections; live feature history and `/stats` are untouched (tested). `/healthz` reports `warmupMs`.
- the detector calls `GET /healthz` once at start-up (`mlClient.warmUp`): it opens the connection, logs which model
  and schema are served, and logs an **error** if the schema differs from `ML_FEATURE_SCHEMA_VERSION`. It sends no logs
  and never throws.

Measured on this machine: warm-up 67–437 ms at start-up; **first `/predict` after a cold restart 21–62 ms** (4 restarts),
against 578 ms before. In isolation (3,000 sequential calls) the service answers in p50 12 ms, p99 82 ms, max 117 ms.

**Live time to first flag** (`backend/scripts/liveShadowDelay.js`, shadow mode, `LOG_LEVEL=debug`): each of the 4 services
with callers broken 5 times for 30 s after 20 s of normal traffic, at 500 / 300 / 150 ms between requests; seconds from the
chaos start to the first flagged error **of the broken service**. Raw data: `docs/benchmark-data/live-shadow-v1.json`, `-v2.json`.

| 20 outages | Median | p95 | Never | Model unavailable (errors during outages) |
|---|---|---|---|---|
| Rule (`err_60 > 5`) | 0.8 s (v1 run) / 1.4 s (v2 run) | 3.4 s | 0 | – |
| Model v1 | 5.2 s | 20.4 s | 0 | 148 |
| Model v2 | **3.0 s** | 21.6 s | 0 | 61 |

By request interval (model v1 → v2, rule in brackets): 150 ms: median 1.2 → 2.5 s (0.4); 300 ms: 11.0 → 5.6 s (1.5);
500 ms: 9.0 → 12.6 s (2.9). v2 helps at medium rates; at ~2 requests/s both models still need 3–24 s, the low-rate
weakness the offline grid predicted. In 8 of 20 runs the rule was **already firing on the broken service before the
outage** (background noise), so part of its speed is that it fires most of the time anyway (see the false-page rates in
[ml-evaluation.md](ml-evaluation.md#v2-time-to-first-flag-chunk-16a-2026-12-09)).

**Remaining unavailability is not start-up.** Every "model unavailable" burst was one circuit-breaker opening: three calls
over 300 ms in a row under full-stack load, then 10 s of rule-only answers. The cause was found afterwards (next section).

**Decision:** neither model is close to the rule's time to first flag live, so `DETECTOR_MODE` stays `rule` and
`MODEL_VERSION` stays `v1`. To repeat the v2 run: `MODEL_VERSION=v2 ML_FEATURE_SCHEMA_VERSION=2 DETECTOR_MODE=shadow LOG_LEVEL=debug docker compose up -d ml detector`
(one command: see [docker.md](docker.md)), then `node backend/scripts/liveShadowDelay.js`.

## Item 33: the ML service used every CPU (2026-12-09)

**Symptom.** Under full-stack load the detector's ML calls timed out three in a row, the circuit breaker opened, and the rule
answered alone for 10 s: 148 missing answers during the 20 live outages above, and 241 of 247 while the demo was being recorded.

**Measured, not guessed.** The service now returns its own scoring time (`x-process-ms` header, and logs calls over 100 ms);
the client keeps a rolling latency summary; at `LOG_LEVEL=debug` the detector logs its event-loop delay and that summary
every 10 s. Under load (150 ms between requests, an outage) the scoring time itself was ~150 ms (p50) and the ML container
used **280–380% CPU**, more than Kafka or Elasticsearch, for a few small batches a second.

**Cause.** `threadpool_limits(1)` ran before the model was loaded, and a limit only reaches native libraries already loaded.
In the container OpenBLAS (twice) and OpenMP each ran **12 threads**, one per CPU of the Docker VM, so every prediction fanned
out over all CPUs and competed with Kafka and Elasticsearch. **Fix:** `OMP_NUM_THREADS=1` / `OPENBLAS_NUM_THREADS=1` in the
image, the limit applied again after the model loads, and `/healthz` reports `nativeThreads` (the CI smoke test asserts 1).

| Same load | Before | After |
|---|---|---|
| Fast outage traffic, 60 s: ML unavailable | 632 of 656 decisions | **1 of 652** |
| Same with the dashboard open in Edge | 241 of 247 (demo recording) | **4 of 596** |
| ML container CPU | 280–380% | 36–99% |
| Call time p50 / detector event-loop p99 | ~158 ms / up to 295 ms | **~34 ms / 26–75 ms** |
| 20 live outages (`liveShadowDelay.js`): unavailable, all decisions | 301 of 4,281 (7.0%) | **92 of 4,279 (2.1%)** |
| ... during the outages | 148, spread over runs | 54, in **2 of 20** outages |

Raw data: `docs/benchmark-data/live-shadow-v1.json` (before) and `live-shadow-v1-threads-fixed.json` (after).

**What was left, and the second cause.** The 54 came from three breaker openings in two runs, caused by rare multi-second
stalls inside the service (one call took 6.9 s to score a 120-log batch). Replaying 10.4 hours of traffic (600,000 logs,
58,475 calls, batched as the detector sends them) through the scorer outside Docker, with every phase timed, reproduced it:
the worst call took 1,770 ms, of which **1,754 ms was one full garbage-collection pass**. A full pass re-scanned the ~120,000
objects created at start-up (imports and the model) that live as long as the process: 85–400 ms per pass on a laptop,
seconds in a CPU-starved container, and requests queue behind it, so several time out in a row. **Fix:** after the warm-up the
service runs `gc.collect()` then `gc.freeze()`, moving those objects out of the collector's view; `/healthz` reports
`gcFrozen` and the CI smoke test asserts it. Same replay: worst call 1,770 → **222 ms**, none over 300 ms, p50 10.0 → 4.8 ms.

| 20 live outages, same benchmark | Original | Thread fix | **Thread fix + GC freeze** |
|---|---|---|---|
| Decisions without an ML answer | 301 of 4,281 (7.0%) | 92 of 4,279 | **3 of 4,308 (0.1%)** |
| ... during the outages | 148 | 54 | **1** |
| Circuit-breaker openings | several | 3 | **0** |
| Slowest scoring call in the service | 6,881 ms | 6,881 ms | **423 ms** |

Raw data: `docs/benchmark-data/live-shadow-v1-gc-frozen.json`. The remaining full collections scan only objects made since
start-up (about once in ten hours of traffic in the replay, 218 ms). **Defaults are unchanged** (`ML_TIMEOUT_MS=300`,
3 failures, 10 s cooldown): with the cause fixed, timeouts are rare, and a longer timeout would make the detector wait longer
whenever the service hangs, because it waits for each answer.

**What did not change:** v1's time to first flag (median 6.2 s, p95 25.8 s in the re-run vs 5.2 s / 20.4 s before; within
run-to-run noise). The delay is the model, not the infrastructure (see the v2 section of [ml-evaluation.md](ml-evaluation.md#v2-time-to-first-flag-chunk-16a-2026-12-09)).
