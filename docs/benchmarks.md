# Benchmarks (Phase 8b)

Everything here was measured on one laptop with the whole stack in Docker, so treat the numbers as "what this project does on a modest machine", not as capacity planning. Raw results are in [benchmark-data/](benchmark-data/).

## Setup

| | |
|---|---|
| Machine | Intel Core i5-1235U (10 cores / 12 threads), 7.7 GB RAM, Windows 11 |
| Docker Desktop | 12 CPUs visible, **3.9 GB memory** shared by all 10 containers (Kafka, Zookeeper, Elasticsearch 512 MB heap, Mongo, Redis, api, indexer, detector, ML, nginx) |
| Stack | `docker compose up`, **1 indexer**, 1 detector (`DETECTOR_MODE=rule`), `logs.raw` with 3 partitions, load generator on the host |
| Date | 2026-12-07 |

Reproduce: `docker compose up -d`, then `cd simulator && npm install && node loadtest.js --rate=1000 --duration-s=30`. The script sends INFO logs at a fixed rate in 100 ms ticks, listens to the dashboard's Socket.IO feed, samples consumer lag of both groups every second, waits for the pipeline to drain and counts the documents that reached Elasticsearch.

## Throughput and ingest-to-dashboard latency

"Latency" = time between the log's own timestamp (set when sent) and the moment the dashboard socket receives it. By design the API relays live logs in batches every 250 ms and at most 500 per batch, so the live feed **drops** logs above ~2,000/s; the "received" column shows that, it is not data loss (every log still reached Elasticsearch).

| Target logs/s | Run | Sent | Lost (sent − indexed) | Dashboard received | p50 | p95 | max | Max indexer lag (msgs) |
|---|---|---|---|---|---|---|---|---|
| 100 | 1 | 3,000 | 0 | 100% | 394 ms | 1.1 s | – | 100 |
| 500 | 1 (a)| 15,000 | 0 | 100% | 7.4 s | 14.8 s | – | 6,500 |
| 500 | 2 | 15,000 | 0 | 92% | 572 ms | 4.5 s | 5.2 s | 2,550 |
| 500 | 3 | 15,000 | 0 | 100% | 218 ms | 590 ms | 1.3 s | 210 |
| 1,000 | 1 (a)| 27,300 (sent 905/s) | 0 | 90% | 21.9 s | 26.1 s | – | 22,620 |
| 1,000 | 2 | 30,000 | 0 | 100% | 207 ms | 353 ms | 549 ms | 180 |
| 2,000 | 1 | 60,000 | 0 | 85% | 298 ms | 1.3 s | – | 3,000 |
| 2,000 | 2 | 19,200 (**sent only 198/s**) | **-200** | 64% | 2.4 s | 4.6 s | 93.6 s | 9,600 |
| 4,000 | 1 | 120,000 | 0 | 44% | 280 ms | 1.5 s | – | 9,600 |
| 8,000 | 1 | 240,000 | 0 | 25% | 507 ms | 5.0 s | – | 39,680 |

(a) Run while I was building the frontend on the same machine; kept in the table because it shows how fragile the numbers are, but not a clean measurement.

### What I can and cannot claim

- **No log was lost in any run** (sent = indexed) except one where the count came out *higher* than sent (-200): duplicates, most likely from the producer retrying after the stall below. Elasticsearch ids are idempotent per Kafka offset, but a retried *produce* creates a new offset, so duplicates from producer retries are possible (this is Kafka's normal at-least-once behaviour without an idempotent producer).
- **Typical clean result at 500–1,000 logs/s: p50 ≈ 200 ms, p95 ≈ 0.4–0.6 s.** The floor is the indexer's batching (up to `INDEXER_MAX_WAIT_MS` = 1 s) plus the 250 ms relay flush.
- **The results vary a lot between runs on this machine.** Two runs at the same rate differ by 10x in latency (500/s: 218 ms vs 572 ms p50, p95 590 ms vs 4.5 s), and one 2,000/s run stalled the *producer* (198/s achieved, a 94-second worst-case latency). With 3.9 GB for ten containers including Elasticsearch, I suspect memory pressure and garbage collection, but **I did not isolate the cause**. Do not read the 4,000 and 8,000/s rows as capacity: lag was growing during the run (max 9,600 and 39,680 messages) and was drained within seconds afterwards, so the pipeline kept up on average but not instantly.
- **Single run per cell** except 500/s. There are no confidence intervals. A proper benchmark needs repeated runs on a quieter, bigger machine.
- Only the **indexer path** was measured under load. The detector's lag was ≤ 1,200 messages in every run.
- **Not measured:** Elasticsearch bulk times (the indexer logs retries, not durations), scaling with 3 indexers (3 instances were verified to share partitions in Phase 8a, not benchmarked), the dashboard's own rendering speed, long soak runs.

## Time from an error burst to a visible incident

Probe: 10 trials, each a new service sends 8 ERROR logs at once; time until `GET /api/incidents` returns an incident for that service (polled every 25 ms).

| Detector mode | Incident created | p50 | p95 / max |
|---|---|---|---|
| `rule` | 10 / 10 | 100 ms | 422 ms |
| `ml` | 10 / 10, **but see below** | 98 ms | 1.28 s |

**The `ml` row is not a model measurement.** In that run the detector's first request to the ML service timed out (the model was cold), the circuit breaker opened, and the **rule** raised the incidents. The ML service had scored 188 logs and flagged none of them: a cold service with a burst of 8 identical errors is exactly the case the detection-delay experiment predicts the model misses (`docs/ml-serving.md`, plan items 16–17). So the honest summary is: the rule creates an incident from a burst in about 100 ms end to end; the model, in this setup, would not have created one at all; and the fallback path worked as designed.

ML-service latency inside Docker was measured later, after the start-up warm-up and thread fixes (chunk 16b, item 33): first `/predict` after a cold restart 21–62 ms (578 ms before), p50 12 ms / p99 82 ms in isolation, ~34 ms per call under full-stack load. See [ml-serving.md](ml-serving.md).

## Headline numbers (also in the README)

- Sustained **1,000 logs/s** with no loss, p50 ≈ 200 ms ingest-to-dashboard on a laptop with 3.9 GB for Docker (best clean runs; results vary run to run, see above).
- Rule detector: error burst to visible incident **≈ 100 ms** (p50, 10 trials).
