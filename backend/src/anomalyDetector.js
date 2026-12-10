// Kafka consumer feeding the burst detector. Runs as its own process (see apps/detector.js).
// Logic lives in detectorCore.js / windowCounter.js; this file wires the real clients.
const { Kafka } = require("kafkajs");
const { monitorEventLoopDelay } = require("perf_hooks");
const { processAlert } = require("./alertEngine");
const { createWindowCounter, createRedisWindowStore } = require("./windowCounter");
const { createDetector } = require("./detectorCore");
const { createMlClient } = require("./mlClient");
const { DECISIONS_KEY } = require("./detectorDecisions");
const { createLinkSweeper } = require("./linkSweeper");
const { linkCausalIncidents } = require("./causalLinker");
const { createIdleCloser, idleFilter, CLOSE_UPDATE } = require("./idleCloser");
const { getDb } = require("./config/mongo");
const { esClient } = require("./config/elasticsearch");
const { connectMongo, closeMongo } = require("./config/mongo");
const redisClient = require("./config/redis");
const config = require("./config/env");
const logger = require("./logger");

const kafka = new Kafka({ brokers: config.kafka.brokers });
const consumer = kafka.consumer({ groupId: config.kafka.detectorGroupId });

// Window state lives in Redis, so a restart or rebalance doesn't forget recent errors.
const windowCounter = createWindowCounter({
  store: createRedisWindowStore(redisClient),
  windowMs: config.detector.windowMs,
  threshold: config.detector.errorThreshold,
  maxFutureSkewMs: config.detector.maxFutureSkewMs,
});

// The ML service is only contacted in shadow/ml mode; in rule mode no client is built at all.
const mlClient =
  config.detector.mode === "rule"
    ? null
    : createMlClient({
        url: config.ml.url,
        timeoutMs: config.ml.timeoutMs,
        featureSchemaVersion: config.ml.featureSchemaVersion,
        failureThreshold: config.ml.breakerFailures,
        cooldownMs: config.ml.breakerCooldownMs,
        logger,
      });

const detector = createDetector({
  windowCounter,
  processAlert,
  logger,
  mode: config.detector.mode,
  mlClient,
  recordDecision: (outcome) => redisClient.hincrby(DECISIONS_KEY, outcome, 1),
  maxAlertAgeMs: config.detector.maxAlertAgeMs,
});

// Root-cause linking runs a few seconds after an incident opens (see linkSweeper.js).
const incidents = () => getDb().collection("incidents");
const sweeper = createLinkSweeper({
  findDue: () =>
    incidents()
      .find({ linkedAt: { $type: "null" }, createdAt: { $lte: new Date(Date.now() - config.causal.linkDelayMs) } })
      .sort({ createdAt: 1 })
      .limit(20)
      .toArray(),
  link: linkCausalIncidents,
  markLinked: (id) => incidents().updateOne({ _id: id }, { $set: { linkedAt: new Date() } }),
  intervalMs: config.causal.sweepIntervalMs,
  logger,
});

// Incidents with no activity for INCIDENT_IDLE_CLOSE_MS are resolved automatically.
const idleCloser = createIdleCloser({
  close: async (cutoff) => (await incidents().updateMany(idleFilter(cutoff), CLOSE_UPDATE)).modifiedCount,
  idleMs: config.incidents.idleCloseMs,
  intervalMs: config.incidents.idleSweepIntervalMs,
  logger,
});

// Debug-level health line every 10 s: how late this process's event loop runs (a busy loop
// makes timers, including the ML call's timeout, fire late) and the ML call latency.
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
let healthTimer = null;
function startHealthLog() {
  if (!logger.isLevelEnabled?.("debug")) return;
  loopDelay.enable();
  healthTimer = setInterval(() => {
    logger.debug(
      {
        loopDelayP99Ms: Math.round(loopDelay.percentile(99) / 1e6),
        loopDelayMaxMs: Math.round(loopDelay.max / 1e6),
        ml: mlClient ? { ...mlClient.latencySummary(), timeouts: mlClient.stats.timeouts, skipped: mlClient.stats.skippedBreakerOpen } : null,
      },
      "detector health",
    );
    loopDelay.reset();
  }, 10_000);
  healthTimer.unref();
}

async function run() {
  await connectMongo();
  startHealthLog();
  sweeper.start();
  idleCloser.start();
  await consumer.connect();
  await consumer.subscribe({ topic: config.kafka.topic, fromBeginning: config.kafka.detectorFromBeginning });

  logger.info(`Detector mode: ${config.detector.mode}${mlClient ? ` (ML service ${config.ml.url}, timeout ${config.ml.timeoutMs} ms)` : ""}`);
  if (mlClient) await mlClient.warmUp(); // never throws; see mlClient.js
  logger.info(
    `Anomaly detector watching for >${config.detector.errorThreshold} errors / ${config.detector.windowMs / 1000}s per service (event time; not paging errors older than ${config.detector.maxAlertAgeMs / 1000}s)`,
  );

  await consumer.run({
    eachMessage: async ({ partition, message }) =>
      detector.handleMessage({ value: message.value, partition, offset: message.offset }),
  });
}

async function stop() {
  if (healthTimer) clearInterval(healthTimer);
  loopDelay.disable();
  await consumer.disconnect();
  await sweeper.stop();
  await idleCloser.stop();
  await esClient.close();
  await closeMongo();
  await redisClient.quit();
}

module.exports = { run, stop };
