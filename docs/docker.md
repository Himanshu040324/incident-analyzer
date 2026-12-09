# Running in Docker (Phase 8a)

```bash
docker compose up --build                 # everything
docker compose up -d --scale indexer=3    # three indexer instances (one per partition)
docker compose up zookeeper kafka elasticsearch redis mongodb   # infrastructure only (run the code locally)
```

| URL | What |
|---|---|
| http://localhost:8080 | Dashboard (nginx serving the Vite build) |
| http://localhost:4000 | API (`/healthz`, `/readyz`) |
| http://localhost:8100 | ML scoring service (`/healthz`) |

Settings you can override from the shell or a `.env` next to `docker-compose.yml`: `API_KEY` (default `dev-key-change-me`; also baked into the dashboard build for the feedback buttons), `DETECTOR_MODE` (`rule` default), `MODEL_VERSION` (served model, `v1` default), `ML_FEATURE_SCHEMA_VERSION` (what the detector expects the served model to use: `1` for v1, `2` for v2), `LOG_LEVEL` (`info`; `debug` adds one line per shadow decision, used by `backend/scripts/liveShadowDelay.js`), `ML_TIMEOUT_MS` (`300`; per ML call before the rule answers alone. The README demo was recorded with `2000` because the screen recorder slowed this laptop).

- **Set ML settings for `ml` and `detector` in the same command** (or in `.env`). `docker compose up -d detector` also reconciles its `ml` dependency with the *current* shell, so `MODEL_VERSION=v2 docker compose up -d ml` followed by a plain `docker compose up -d detector` silently puts v1 back. The detector's start-up check logs the schema mismatch at error level when this happens.
- **`docker compose up -d` without `--build` reuses old images.** In Chunk 17 the dashboard image was 42 hours older than the code and had no Acknowledge button at all. After pulling or changing code, use `docker compose up -d --build`.

## Design

- **One backend image, three commands** (`api`, `indexer`, `detector`); `node` is PID 1 so `docker stop`'s SIGTERM reaches the app's shutdown handler. Non-root user, production dependencies only.
- **Kafka has two listeners:** `kafka:29092` for containers, `localhost:9092` for the host (simulator, local `npm run dev`). Running the code locally against the compose infrastructure still works unchanged.
- **Health checks and `depends_on: service_healthy`** for every infrastructure service, the API (`/healthz`) and the ML service; the detector waits for ML too. Zookeeper needs `ruok` whitelisted for its check.
- **The dashboard's API URL is a build argument** (`VITE_API_URL`, the URL the *browser* uses), not a runtime setting. Changing it means rebuilding the frontend image.
- Topics are created by the indexer/detector at start (`ensureTopics`): `logs.raw` with `KAFKA_PARTITIONS` (3), `logs.dlq` with 1.

## What was verified (Windows + Docker Desktop, 2026-12-07)

- `docker compose up -d`: all 10 containers reach healthy/running; `/readyz` reports mongo, redis, elasticsearch, kafka ok; dashboard answers 200.
- Simulator with chaos on the host -> Kafka -> containers: logs indexed into `logs-YYYY.MM.DD`, incidents created and returned by the API, consumer lag 0.
- **Three indexers on three partitions:** `kafka-consumer-groups --describe` showed each partition owned by a different consumer; the group rebalanced when instances were added and removed.
- **Graceful shutdown (open item 4):** `docker stop` on the api, detector and indexer logged `SIGTERM received, shutting down` and exited with code 0 (not 137), inside the 10 s forced-exit limit. Verified on Linux containers, which a Windows host process could not show.

## Honest limits

- **Tested from a clean machine on every push:** the CI job `compose-smoke` runs `docker compose up -d --build --wait` on a fresh GitHub runner (no images, volumes or cache), then `scripts/compose-smoke.sh`: `/readyz` sees all four dependencies, the dashboard and the warmed-up ML service answer, and a simulated payment-service outage must reach Elasticsearch and open an incident. First run: stack healthy after 105 s, whole job 2 min 56 s. Run the same check locally with `bash scripts/compose-smoke.sh` (needs `npm ci` in `simulator/`).
- **The compose recreate wiped the old dev Elasticsearch and Kafka state** (no volumes for them; Mongo's volume was kept). The legacy `logs` index went with it, which closes that open item, but by side effect, not by a migration.
- `logs.raw` kept 1 partition in an existing Kafka volume; it was raised to 3 by hand (`kafka-topics --alter`). A fresh volume gets 3 from `ensureTopics`. Partition count only grows; keys re-map for new messages.
- The ML service is a **single instance** (its state is in memory), so don't scale `ml`. The rate limiter is still per-process (open item 7), so scaling `api` multiplies the budget.
- The Mongo/ES/Kafka ports are published to the host for local development; the compose file has no authentication. Not a production deployment.
- No container resource limits, no TLS, no log shipping.
