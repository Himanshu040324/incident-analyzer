# Production Incident Analyzer

[![CI](https://github.com/Himanshu040324/incident-analyzer/actions/workflows/ci.yml/badge.svg)](https://github.com/Himanshu040324/incident-analyzer/actions/workflows/ci.yml)

A log-ingestion and incident-detection pipeline for distributed services. Services emit logs into Kafka; the backend indexes them in Elasticsearch, detects error bursts, deduplicates alerts, opens incidents in MongoDB, links related incidents by trace, and shows it all on a live React dashboard.

> **Status:** working end-to-end on a local, simulated workload. It is a learning/portfolio project, not production software. See [Known limitations](#known-limitations) and [IMPROVEMENT_PLAN.md](IMPROVEMENT_PLAN.md).

![Demo: payment-service breaks, incidents open, the drawer shows the model's confidence, the graph ranks payment-service as the root cause, the incident is acknowledged and resolved](docs/media/demo.gif)

*64 s, recorded from the Docker stack with the simulator breaking `payment-service` and the detector in `shadow` mode (so incidents carry the model's score). For the recording `ML_TIMEOUT_MS` was 2000: the screen recorder slows this laptop enough that the default 300 ms trips the ML circuit breaker (see item 33 in the plan). Higher quality: [docs/media/demo.mp4](docs/media/demo.mp4).*

## What it does today

| Capability | Implemented | Where |
|---|---|---|
| Log ingestion via Kafka (3-partition topic, keyed by service) | Yes | `simulator/`, `backend/src/config/ensureTopics.js` |
| Index logs into Elasticsearch: bulk, idempotent (`_id` = topic-partition-offset), retried with backoff, poison messages to a dead-letter topic | Yes | `backend/src/indexer.js`, `indexerCore.js` |
| Search/filter logs (service, level, text, time range) | Yes | `GET /api/logs`, `SearchFilters.jsx` |
| Live log feed over Socket.IO | Yes | `LogFeed.jsx` |
| Burst detection: more than N ERROR/CRITICAL logs per service in a sliding window kept in Redis (survives restarts, idempotent per Kafka offset, skips malformed messages) | Yes | `backend/src/detectorCore.js`, `windowCounter.js` |
| Alert deduplication (atomic Redis `SET NX EX`) + suppressed counter; recurrences update the open incident | Yes | `backend/src/alertEngine.js` |
| Incidents stored in MongoDB, live "new incident" events | Yes | `alertEngine.js`, `IncidentsPanel.jsx` |
| Optional Slack notification | Yes (set `SLACK_WEBHOOK_URL`) | `alertEngine.js` |
| Topology-aware incident linking (cause → effect), ranked root-cause candidates with confidence and reasons, graph view | Yes; correlation with a direction: 90% top-1 offline (200 simulated runs), 51 of 52 live through the running stack one outage at a time, 44 of 48 live when two outages overlap; see [Root-cause linking](#root-cause-linking) | `causalCore.js`, `topology.json`, `RootCauseGraph.jsx` |
| Acknowledge / resolve incidents; idle incidents auto-resolve after `INCIDENT_IDLE_CLOSE_MS` (15 min) | Yes: Acknowledge / Resolve buttons in the incident drawer (needs `VITE_API_KEY`); clicked through in a browser check (Chunk 17) | `PATCH /api/incidents/:id`, `IncidentDrawer.jsx`, `idleCloser.js` |
| Labeled dataset generator for the ML classifier (8 scenario types, split by scenario; options for request rate, cold starts, background noise) | Yes, see [docs/dataset.md](docs/dataset.md) | `simulator/dataset.js` |
| MTTR trend, leaderboard, summary analytics | API only, no UI | `GET /api/analytics/*` |
| ML incident classifier: features, rule baselines, gradient boosting, held-out evaluation | v1: offline precision 0.92 / recall 0.99 per error row. Measured as a pager would see it, v1 pages for most harmless scenarios; v2 (served optionally) cuts false pages to 45% (rule: 92.5%) at row precision 0.98. Synthetic data; see [docs/ml-evaluation.md](docs/ml-evaluation.md) | `ml/`, `ml/ttff.py` |
| ML detector integration: FastAPI scoring service, `DETECTOR_MODE=rule\|shadow\|ml` with timeout, circuit breaker and rule fallback, "ML confidence" and false-alarm feedback in the dashboard | Built, with a start-up warm-up. Live, over 20 outages, the model flags later than the rule (median 3.0 s for v2, 5.2 s for v1, 0.8–1.4 s for the rule), so the default stays `rule`. See [docs/ml-serving.md](docs/ml-serving.md) | `ml/serving/`, `backend/src/mlClient.js`, `detectorCore.js` |
| Simulator with a service dependency graph; chaos mode breaks one service and its callers fail because of it (press Enter, or use flags) | Yes | `simulator/` |

## Measured performance

On a laptop (i5-1235U, 3.9 GB for Docker), one indexer: **1,000 logs/s sustained with no loss and p50 ≈ 200 ms from send to dashboard** in the clean runs; an error burst becomes a visible incident in **~100 ms** (rule detector, p50 of 10 trials). Results vary a lot between runs on this machine and one run stalled; full tables, setup and what was *not* measured are in [docs/benchmarks.md](docs/benchmarks.md).

## Architecture

```text
 simulator ──► Kafka (logs.raw, 3 partitions)
                 │
   ┌─────────────┴──────────────┐
   │ process: indexer           │ process: detector
   │  Kafka ─► ES bulk (+DLQ)   │  Kafka ─► sliding window (Redis sorted sets)
   │  publishes "new-log"       │   ─► alert processor ── Redis (atomic dedup, counters)
   │                            │   ─► MongoDB incidents ─► causal linker ─► incident_links
   │                            │   ─► Slack (optional); publishes "new-incident"
   └─────────────┬──────────────┴─────────────┘
                 ▼
        Redis pub/sub  (channel incident-analyzer:events)
                 ▼
 process: api  (Express REST + Socket.IO)  ◄──►  React dashboard (Vite)
   relays "new-incident" immediately, "new-logs" in batches (≤ 1 per 250 ms)
```

The API, indexer and detector are **three separate processes** that share no memory. They coordinate only through Kafka, Redis, Mongo and Elasticsearch, so each can be restarted (or, later, scaled) on its own. Live events are fire-and-forget over Redis pub/sub: if the API is down, dashboards miss live updates, but no data is lost (it is in Elasticsearch/Mongo).

## Tech stack

- **Backend:** Node.js, Express 5, Socket.IO, KafkaJS, `@elastic/elasticsearch`, ioredis, MongoDB driver, pino
- **Frontend:** React 19, Vite, Tailwind, React Flow, Axios, socket.io-client
- **Infra (Docker Compose):** Kafka + Zookeeper, Elasticsearch 8, Redis 7, MongoDB 7

## Project structure

```text
incident-analyzer/
├── backend/
│   ├── .env.example            # all configuration, documented
│   └── src/
│       ├── apps/               # process entry points: api.js, indexer.js, detector.js
│       ├── indexer.js          # Kafka -> Elasticsearch (wiring)
│       ├── indexerCore.js      # parse/validate, bulk, retry, DLQ, offset handling (tested)
│       ├── retry.js            # exponential backoff with jitter
│       ├── events.js           # Redis pub/sub event bus (publisher + API-side relay with log batching)
│       ├── lifecycle.js        # fail-fast startup + graceful SIGINT/SIGTERM shutdown
│       ├── anomalyDetector.js  # Kafka consumer wiring for the detector
│       ├── detectorCore.js     # per-message detector logic (tested)
│       ├── windowCounter.js    # sliding window over a memory or Redis store (tested)
│       ├── logIndex.js         # daily index names + ILM retention policy/template builders
│       ├── fingerprint.js      # alert identity for dedup (unit-tested)
│       ├── alertEngine.js      # wires the real Redis/Mongo/Slack/socket into the processor
│       ├── alertProcessor.js   # dedup -> incident -> notify -> link (all I/O injected, tested)
│       ├── incidentLifecycle.js# atomic acknowledge/resolve + recurrence updates
│       ├── notifier.js         # Slack + socket notification, never throws
│       ├── app.js              # Express app factory (used by apps/api.js and tests)
│       ├── middleware/         # ObjectId validation
│       ├── topology.js         # dependency graph: transitive closure, cycle check (tested)
│       ├── causalCore.js       # cause -> effect linking rules, reconciliation (tested)
│       ├── causalLinker.js     # wires causalCore to Elasticsearch + Mongo
│       ├── linkSweeper.js      # links new incidents a few seconds after they open (durable)
│       ├── logger.js           # pino logger
│       ├── config/             # env.js (validated config), mongo + indexes.js, redis, elasticsearch, topics
│       └── routes/             # logs.js, incidents.js (incidents + analytics + graph)
├── backend/test/               # Jest unit tests
├── topology.json               # service dependency graph, shared by the simulator and the backend
├── .github/workflows/ci.yml    # lint + test + build on every push/PR
├── frontend/                   # React dashboard (src/components/*)
├── simulator/                  # Kafka log producer with trace-correlated flows + chaos mode
├── docker-compose.yml          # infrastructure + api, indexer, detector, ML service, dashboard
└── IMPROVEMENT_PLAN.md         # roadmap
```

## Running with Docker (everything in containers)

```bash
docker compose up --build          # dashboard http://localhost:8080, API http://localhost:4000
cd simulator && npm install && node index.js    # traffic from the host (Kafka is on localhost:9092)
docker compose up -d --scale indexer=3          # three indexer instances share the 3 partitions
```

Containers wait for their dependencies' health checks. `API_KEY` (default `dev-key-change-me`) and `DETECTOR_MODE` (default `rule`) can be set in the shell or a `.env` file next to the compose file. Details and what was verified: [docs/docker.md](docs/docker.md). The "Running locally" steps below start only the infrastructure in Docker and run the code on your machine.

## Running locally

**Prerequisites:** Node.js 20+, Docker (with Compose).

```bash
# 1. Install dependencies (each folder is its own package)
cd backend   && npm install && cd ..
cd frontend  && npm install && cd ..
cd simulator && npm install && cd ..

# 2. (Optional) configuration. Defaults work with the compose file.
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env

# 3. Start infrastructure only
docker compose up -d zookeeper kafka elasticsearch redis mongodb

# 4. Start the backend: three processes (api, indexer, detector) in one terminal
cd backend && npm run dev
#    or run them separately, one terminal each:
#    npm run api   |   npm run indexer   |   npm run detector

# 5. Start the log simulator (new terminal). Press ENTER to break a random service for 30s,
#    or choose it: node index.js --chaos-root=payment-service --chaos-after=20 --chaos-duration=30
cd simulator && node index.js

# 6. Start the dashboard (new terminal)
cd frontend && npm run dev      # http://localhost:5173
```

Elasticsearch needs a minute to become ready on first start.

## Tests and CI

```bash
cd backend && npm test        # Jest: 405 tests (no infrastructure needed)
cd backend && npm run lint
cd simulator && npm test      # request planner, scenarios, dataset generator (38 tests)
cd ml && python -m pytest -q tests   # features, serving, metrics, time-to-first-flag, hybrid simulation (73 tests)
cd frontend && npm run lint && npm run build
```

GitHub Actions runs these on every push to `master` and on every pull request, builds the Docker images, and starts the whole stack on a fresh runner for an end-to-end smoke test (`scripts/compose-smoke.sh`). Covered: window counter, fingerprinting, the alert-to-incident pipeline (including a concurrent-duplicate race), the incident state machine, indexer core (bulk, DLQ, retry), causal linking and root-cause ranking, API routes and middleware (supertest with in-memory fakes), the ML client's timeout and circuit breaker, and the Python feature code (no future leakage, parity with serving). **Not covered:** anything against real Kafka/ES/Mongo/Redis (that was checked by hand and by the live scripts in `backend/scripts/`), and the dashboard has no automated tests (a scripted browser check was run once, in Chunk 17).

## Root-cause linking

`topology.json` lists, for each service, the services it **calls** (`dependsOn`). If `order-service` calls `payment-service` and payment breaks, order's calls fail, so the `payment-service` incident is a possible **cause** of the `order-service` incident. Links are stored as `cause → effect` in `incident_links`.

A link is created only when **all** of these hold (`backend/src/causalCore.js`):

1. the effect's service really depends on the cause's service (directly or indirectly), per `topology.json`;
2. in a trace they share, the dependency logged an ERROR/CRITICAL **before** the effect's service did, and within `CAUSAL_TRACE_WINDOW_MS` (30 s);
3. the cause incident was active around that error (within `CAUSAL_INCIDENT_WINDOW_MS`, 60 s), so an old incident of the right service is never picked;
4. no closer cause explains it: if both `payment` and `order` incidents qualify for `api-gateway`, only `order → api-gateway` is kept.

It does not depend on which incident opened first. When an incident opens, the linker checks it as an effect *and* as a cause of existing incidents, and reconciles the stored links (adds missing ones, removes shortcut edges that a newly opened intermediate incident makes redundant).

Linking runs a few seconds after an incident opens (`CAUSAL_LINK_DELAY_MS`), because the evidence logs are not searchable in Elasticsearch the instant the incident fires. Incidents are created with `linkedAt: null` and a sweeper in the detector process links them, so a restart loses nothing.

### Ranking

`GET /api/incidents/:id/graph` collects the linked group and returns `rootCandidates`, each with a `score`, a `confidence` (its share among the candidates), the three signals behind it (trace coverage, depth in the dependency chain, how early it opened) and plain-language `reasons`. The drawer shows them under the graph. Links backed by under half of the effect's sampled traces count as coincidence. The graph is cycle-safe and capped at `CAUSAL_GRAPH_MAX_NODES` incidents.

Measured with `npm run eval:root-cause` (in `backend/`): over 200 simulated chaos runs the top candidate was the injected service **90%** of the time (88.5% before item 31's evidence fix), against 25.5% for "the earliest incident wins". With two overlapping outages (`-- --overlap`) each outage's own graph named its root **76%** of the time (44.8% before). These are simulator numbers, not production numbers. Live through the running Docker stack: **51 of 52** one outage at a time (`npm run eval:root-cause:live`; 95% interval 90–100%), and **44 of 48** outages (92%, interval 80–97%) when two overlap within the 60 s linking window (`npm run eval:root-cause:live-overlap`; before the fix 3 of 8). An incident's sampled traces come from errors of its own type, which is what fixed the overlaps. Algorithm, assumptions, limits and the live results: [docs/root-cause.md](docs/root-cause.md).

**This is correlation with a direction, not proof of causation.** It cannot tell a real cascade from two unrelated errors that happened to occur in order on the same trace, and it knows nothing about services missing from `topology.json`.

## Ingestion guarantees

The indexer (`backend/src/indexerCore.js`) is **at-least-once and idempotent**:

- Logs are written with Elasticsearch `bulk` (up to `INDEXER_BULK_SIZE` per request). Kafka offsets are resolved only after a chunk is fully handled, so a crash or shutdown replays at most the unfinished chunk.
- Each document's `_id` is `topic-partition-offset`, so a replayed message overwrites its earlier copy instead of creating a duplicate.
- Transient failures (Elasticsearch unreachable, per-document `429`/`5xx`) are retried with exponential backoff and jitter; only the failing documents are resent. If retries run out the batch fails and Kafka redelivers it.
- **Poison messages never block a partition.** Unparseable JSON, empty values, logs missing `service`/`level`/`message`/`timestamp`, and documents Elasticsearch permanently rejects (4xx) are sent to the dead-letter topic `logs.dlq` with the error, source topic/partition/offset, and the raw payload. If the DLQ itself is unavailable, the chunk fails and is retried rather than dropping the message.
- On `SIGINT`/`SIGTERM` the consumer finishes the in-flight chunk, commits its offset, then disconnects.

Nothing consumes or replays `logs.dlq` yet; inspect it with any Kafka consumer (for example `kafka-console-consumer --topic logs.dlq`).

## Storage and retention

- **Elasticsearch:** logs are written to **daily indices** (`logs-YYYY.MM.DD`, named from each log's own UTC timestamp so a replayed message lands in the same index). An index template gives every one the mapping, one shard and no replicas, and an ILM policy (`logs-retention`) deletes an index `LOG_RETENTION_DAYS` (default 7) after it was created. The API searches `logs-*`. A plain index named `logs` from older versions is no longer read or written and never expires; the indexer warns if it exists, and you can delete it.
- **MongoDB:** the `incidents` and `incident_links` collections have indexes matching the queries the app actually runs (recurrence lookup, open-incident list, latest-incident-by-service, analytics ranges, graph traversal). They are created at startup and were checked with `explain()`: no collection scans. Incidents themselves have no expiry yet.
- **Detector window:** one Redis sorted set per service (`window:<service>`), scored by time, with a TTL so idle services clean up. Entries are keyed by Kafka `partition-offset`, so a redelivered message is counted once, and a restarted or second detector instance sees the same state.
- **Where a new consumer group starts:** `KAFKA_INDEXER_FROM_BEGINNING=true` (safe, writes are idempotent) and `KAFKA_DETECTOR_FROM_BEGINNING=false` (replaying old errors would raise alerts for events that are long over). Groups that already have committed offsets ignore both and resume where they left off.

## Configuration

All backend settings are read once in [`backend/src/config/env.js`](backend/src/config/env.js), validated at startup (a malformed value fails fast), and documented in [`backend/.env.example`](backend/.env.example): Kafka brokers/topic/groups, Elasticsearch URL/index, Mongo URI/DB, Redis host/port, API port, CORS origin, detector window/threshold/dedup TTL, log level, and the optional Slack webhook. The simulator honours `KAFKA_BROKERS` and `KAFKA_TOPIC`; the frontend honours `VITE_API_URL`.

## API

| Method | Path | Notes |
|---|---|---|
| GET | `/healthz` | Process is up (no dependency checks) |
| GET | `/readyz` | 200 only if Mongo, Redis, Elasticsearch and Kafka answer within `READY_TIMEOUT_MS`; otherwise 503 naming the one that is down |
| GET | `/api/logs` | Query: `service`, `level`, `q`, `from`, `to`, `size` (1–200, default 50), `page` (`page × size` ≤ 10 000). Invalid input is a 400 |
| GET | `/api/incidents` | Query: `status` (`open` default, `acknowledged`, `resolved`, `all`), `limit` (1–200), `page`. Body is an array; totals are in `X-Total-Count`, `X-Page`, `X-Limit` |
| GET | `/api/incidents/:id` | Includes suppressed-alert count from Redis |
| GET | `/api/incidents/:id/graph` | Linked incidents (BFS over `incident_links`) |
| PATCH | `/api/incidents/:id` | `{"action": "acknowledge" \| "resolve"}`, header `x-api-key`. Atomic; 401 bad/missing key, 400 bad id/action/JSON, 404 unknown, 409 illegal transition |
| POST | `/api/incidents/:id/feedback` | `{"verdict": "false_alarm" \| "confirmed", "note"?}`, header `x-api-key`. Stores the analyst's verdict on the incident (future training labels) |
| GET | `/api/analytics/detector` | Active `DETECTOR_MODE`, shadow scoreboard (rule vs model agreement) and feedback counts |
| GET | `/api/analytics/summary` | Today's incidents, avg MTTR, duplicates suppressed in the last 24 h (hourly counters, no key scan), services seen. Cached `SUMMARY_CACHE_MS` (5 s) |
| GET | `/api/analytics/mttr-trend` | 7-day MTTR per service per day |
| GET | `/api/analytics/leaderboard` | Incident count per service, 7 days |

Socket.IO events pushed to the dashboard: `new-logs` (an array, batched) and `new-incident`.

## Known limitations

Stated plainly, because they matter more than the feature list:

- **Root-cause links are correlation, not proof** (see [Root-cause linking](#root-cause-linking)). Coincidental baseline errors that happen to occur in dependency order on one trace can produce a link. Services not in `topology.json` are never linked, and the topology is hand-maintained.
- **Ranking is hand-weighted and noise-sensitive.** Weights and thresholds were not learned from real incidents, and a routine error burst in a dependency can still be ranked above the real cause (most of the ~10% misses). Accuracy was measured on simulator traffic only. Overlapping outages still share one connected graph; ranking is right for most of them (44 of 48 live), and an outage whose errors all land in incidents another outage already opened gets no graph of its own. See [docs/root-cause.md](docs/root-cause.md).
- **Links appear a few seconds after an incident opens** (the link delay plus a sweep tick), not instantly.
- **A database from before topology-aware linking keeps its old links** until cleaned: they can connect incidents that were never related. `npm run cleanup:legacy-links` (in `backend/`) shows what would go; add `-- --apply --backup=DIR` to back them up and delete them (`--restore=FILE` undoes it). The development database was cleaned on 2026-12-09 (43 incidents, 140 links).
- **The default detector is a fixed threshold** (more than 5 errors per service per 60 s; window state in Redis, so it survives restarts). In this simulator it fires on background noise much of the time: it would have paged for 92.5% of harmless test scenarios.
- **A recurrence that arrives while the first alert is still being saved** is only counted in the Redis suppressed counter, not on the incident.
- **The detector's window runs on each log's own timestamp** (event time), so a backlog read in seconds after downtime is not mistaken for a burst, and an error older than `DETECTOR_MAX_ALERT_AGE_MS` (5 min) when it would fire is not paged. The window trusts the services' clocks: a timestamp ahead of the detector's clock is clamped to at most `DETECTOR_MAX_FUTURE_SKEW_MS` (5 s) ahead, and an error more than one window behind the newest one seen for its service is ignored as late. Logs without a timestamp fall back to processing time.
- **The detector counts all of a service's errors together** and labels the incident with whichever message crossed the threshold (a service with three error messages can open up to three incidents).
- **Retention deletion has not been observed,** only that the policy is accepted and attached (ILM runs every 10 minutes and the policy waits 7 days). Mongo incidents never expire.
- **Verified live, with gaps.** Run against real Kafka/Elasticsearch/Redis/Mongo: live feed, DLQ routing, an Elasticsearch outage with zero lost offsets, backlog drain after a restart, 3 indexers each owning one partition, clean SIGTERM shutdown in the containers. A clean-machine build is checked on every push (CI job `compose-smoke`: fresh runner, `docker compose up --build`, then a simulated outage must open an incident). Not verified: several detector instances at once.
- **Partition count is not enforced:** `ensureTopics` creates `logs.raw` with 3 partitions but cannot change an existing topic; it logs a warning if the partition count is lower than configured.
- **No DLQ tooling:** dead-lettered logs are kept but there is no UI or replay command.
- **Live events can be lost:** Redis pub/sub does not buffer, so dashboards miss events while the API is down or reconnecting.
- **API protection is basic.** One shared `API_KEY` guards `PATCH` (required when `NODE_ENV=production`); reads are open, there are no users or roles. The rate limiter (`RATE_LIMIT_MAX` per IP per window) lives in each API process's memory, so several instances each get their own budget, and behind a proxy `TRUST_PROXY` must be set or every client shares one IP. The security headers are a small hand-written subset of what `helmet` sets. `/api/logs` cannot page past 10 000 results (an Elasticsearch limit); narrow with `from`/`to`. The dashboard's key is baked into its build (`VITE_API_KEY`), so anyone who can load the page can use it.
- **No integration tests against real infrastructure;** see [Tests and CI](#tests-and-ci).
- **Dashboard gaps:** no UI for MTTR or analytics; no automated UI tests.
- **The ML call can still time out, rarely.** Two causes were found and fixed: the ML service ran 12 native threads per call, and Python's garbage collector re-scanned the loaded model for seconds in the middle of requests. Over 20 live outages, decisions without an ML answer fell from 7.0% to 0.1%, and the circuit breaker never opened ([docs/ml-serving.md](docs/ml-serving.md#item-33-the-ml-service-used-every-cpu-2026-12-09)). If three calls in a row ever time out, the rule answers alone for 10 s.
- **The ML detector is slower than the rule at spotting some outages.** v1 took 7–35 s against the rule's 1–5 s. A retrained v2 pages fast-failing services within 0.5–4 s and cuts false pages from 78% to 45% of noise scenarios, but it still never pages a service failing at 1 request/s within 40 s, and it missed the bar set before training. Live, over 20 outages, the rule flags in 0.8 s (median) / 3.4 s (p95), v1 in 5.2 s / 20.4 s and v2 in 3.0 s / 21.6 s ([docs/ml-serving.md](docs/ml-serving.md#warm-up-and-the-live-re-run-chunk-16b-2026-12-09)). So v1 stays served and `DETECTOR_MODE` defaults to `rule`. Everything is simulator data. See [docs/ml-evaluation.md](docs/ml-evaluation.md#v2-time-to-first-flag-chunk-16a-2026-12-09).
- **Benchmarks are from one laptop and vary run to run** (one run stalled); see [docs/benchmarks.md](docs/benchmarks.md).
Open items with their status are tracked in section 4b of [IMPROVEMENT_PLAN.md](IMPROVEMENT_PLAN.md).

## Future work

The plan's nine phases are done (see the final review at the end of [IMPROVEMENT_PLAN.md](IMPROVEMENT_PLAN.md)). The next steps with the most value, in order:

1. **A detector whose threshold routine noise does not cross** (per-service baselines, or grouping errors by type). Letting the model gate the current rule was tried offline and did not cut false pages (92.5% → 92.5%): harmless noise keeps the rule firing longer than any acceptable hold ([docs/ml-evaluation.md](docs/ml-evaluation.md#hybrid-detection-offline-chunk-h1-2026-12-10-no-go)).
2. **Root cause for more than two simultaneous failures,** and for failures that don't follow the call graph (retries, async work); two overlapping outages are handled (44 of 48 live).
3. **Retrain from analyst feedback** (the False alarm / Real incident buttons already store it).
4. **Group detector errors by type** rather than by service, and a shared rate limiter for several API instances.
5. **Integration tests** against real infrastructure (Testcontainers) and a benchmark on a bigger machine.

## License

Educational and portfolio project.
