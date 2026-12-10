// Single source of truth for configuration.
// Loads .env (if present), validates, and exports one frozen config object.
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env"), quiet: true });

function str(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === "") {
    if (fallback === undefined) {
      throw new Error(`Missing required environment variable: ${name}`);
    }
    return fallback;
  }
  return v;
}

function num(name, fallback) {
  const raw = str(name, String(fallback));
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Environment variable ${name} must be a number, got "${raw}"`);
  }
  return n;
}

function oneOf(name, fallback, allowed) {
  const v = str(name, fallback);
  if (!allowed.includes(v)) throw new Error(`Environment variable ${name} must be one of ${allowed.join("|")}, got "${v}"`);
  return v;
}

function apiKey() {
  const key = process.env.API_KEY || null;
  if (!key && process.env.NODE_ENV === "production") {
    throw new Error("API_KEY is required when NODE_ENV=production (it protects PATCH /api/incidents/:id)");
  }
  return key;
}

const config = Object.freeze({
  env: str("NODE_ENV", "development"),
  logLevel: str("LOG_LEVEL", "info"),

  api: {
    port: num("API_PORT", 4000),
    corsOrigin: str("CORS_ORIGIN", "http://localhost:5173"),
    // Shared secret for mutating routes (header x-api-key). Required in production.
    apiKey: apiKey(),
    rateLimitWindowMs: num("RATE_LIMIT_WINDOW_MS", 60000),
    rateLimitMax: num("RATE_LIMIT_MAX", 300), // requests per IP per window
    // Set to the number of proxies in front of the API (1 behind nginx/ALB) so rate limiting
    // sees real client IPs; leave 0 when clients connect directly.
    trustProxy: num("TRUST_PROXY", 0),
    summaryCacheMs: num("SUMMARY_CACHE_MS", 5000),
    readyTimeoutMs: num("READY_TIMEOUT_MS", 2000),
  },

  kafka: {
    brokers: str("KAFKA_BROKERS", "localhost:9092")
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean),
    topic: str("KAFKA_TOPIC", "logs.raw"),
    dlqTopic: str("KAFKA_DLQ_TOPIC", "logs.dlq"),
    partitions: num("KAFKA_PARTITIONS", 3),
    indexerGroupId: str("KAFKA_INDEXER_GROUP", "es-indexer-group"),
    detectorGroupId: str("KAFKA_DETECTOR_GROUP", "anomaly-detector-group"),
    // Only matters for a consumer group with no committed offset (first start).
    // Existing groups always resume from their committed offset.
    // Indexer: true is safe (writes are idempotent). Detector: false, because replaying
    // old errors through a live window would fire alerts for events that are long over.
    indexerFromBeginning: str("KAFKA_INDEXER_FROM_BEGINNING", "true") === "true",
    detectorFromBeginning: str("KAFKA_DETECTOR_FROM_BEGINNING", "false") === "true",
  },

  elasticsearch: {
    node: str("ELASTICSEARCH_URL", "http://localhost:9200"),
    index: str("ELASTICSEARCH_INDEX", "logs"), // prefix: documents go to <prefix>-YYYY.MM.DD
    retentionDays: num("LOG_RETENTION_DAYS", 7),
  },

  mongo: {
    uri: str("MONGO_URI", "mongodb://localhost:27017"),
    dbName: str("MONGO_DB", "incident-analyzer"),
  },

  redis: {
    host: str("REDIS_HOST", "localhost"),
    port: num("REDIS_PORT", 6379),
  },

  indexer: {
    bulkSize: num("INDEXER_BULK_SIZE", 500), // max logs per Elasticsearch bulk request
    maxWaitMs: num("INDEXER_MAX_WAIT_MS", 1000), // max time Kafka holds a fetch open to fill a batch
    maxRetries: num("INDEXER_MAX_RETRIES", 5),
    retryBaseMs: num("INDEXER_RETRY_BASE_MS", 200),
  },

  causal: {
    topologyPath: str("TOPOLOGY_PATH", path.resolve(__dirname, "../../../topology.json")),
    // How long before an incident's own error in a trace to look for a dependency's error.
    traceWindowMs: num("CAUSAL_TRACE_WINDOW_MS", 30000),
    // An upstream incident only counts if it was active within this long of the evidence.
    incidentWindowMs: num("CAUSAL_INCIDENT_WINDOW_MS", 60000),
    // Wait before linking so the evidence logs have been indexed (bulk wait + refresh ~ 2s).
    linkDelayMs: num("CAUSAL_LINK_DELAY_MS", 3000),
    sweepIntervalMs: num("CAUSAL_SWEEP_INTERVAL_MS", 2000),
    // Largest root-cause graph the API will assemble for one incident.
    graphMaxNodes: num("CAUSAL_GRAPH_MAX_NODES", 50),
  },

  incidents: {
    // An open/acknowledged incident with no new errors for this long is resolved automatically.
    // Keep it above DEDUP_TTL_SECONDS so a still-suppressed alert can't hit a just-closed incident.
    idleCloseMs: num("INCIDENT_IDLE_CLOSE_MS", 900000),
    idleSweepIntervalMs: num("INCIDENT_IDLE_SWEEP_MS", 60000),
  },

  detector: {
    // rule: the threshold rule decides.  shadow: the rule decides, the ML model is scored and
    // compared.  ml: the model decides, and the rule takes over whenever the model is unavailable.
    mode: oneOf("DETECTOR_MODE", "rule", ["rule", "shadow", "ml"]),
    windowMs: num("WINDOW_MS", 60000),
    errorThreshold: num("ERROR_THRESHOLD", 5),
    // The window runs on each log's own timestamp. A timestamp further ahead of this process's
    // clock than this is clamped, so one bad clock cannot push a service's window ahead.
    maxFutureSkewMs: num("DETECTOR_MAX_FUTURE_SKEW_MS", 5000),
    // An error older than this when it would fire is not paged (backlog after downtime).
    maxAlertAgeMs: num("DETECTOR_MAX_ALERT_AGE_MS", 300000),
    dedupTtlSeconds: num("DEDUP_TTL_SECONDS", 300),
  },

  ml: {
    url: str("ML_SERVICE_URL", "http://127.0.0.1:8100"),
    timeoutMs: num("ML_TIMEOUT_MS", 300),
    // After this many consecutive failures stop calling the service for cooldownMs (use the rule).
    breakerFailures: num("ML_BREAKER_FAILURES", 3),
    breakerCooldownMs: num("ML_BREAKER_COOLDOWN_MS", 10000),
    featureSchemaVersion: num("ML_FEATURE_SCHEMA_VERSION", 1),
  },

  // Optional: alerts are skipped (with a debug log) when unset.
  slackWebhookUrl: process.env.SLACK_WEBHOOK_URL || null,
});

module.exports = config;
