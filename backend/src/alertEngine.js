// import
const crypto = require('crypto');
const redisClient = require('./config/redis');
const axios = require('axios');
const { getDb } = require('./config/mongo');
const config = require('./config/env');
const logger = require('./logger');

const DEDUP_TTL = config.detector.dedupTtlSeconds;

const { getIo } = require('./socket');
const { linkCausalIncidents } = require("./causalLinker");


function buildFingerprint(alert) {
  const key = `${alert.service}:${alert.errorType}:${alert.severity}`;
  return crypto.createHash('md5').update(key).digest('hex');
}

// step 5
async function incrementSuppressionCounter(fingerprint) {
  await redisClient.incr(`suppressed:${fingerprint}`);
  await redisClient.expire(`suppressed:${fingerprint}`, 3600); // keep 1hr for dashboard
}

async function processAlert(alert) {
  const fingerprint = buildFingerprint(alert);
  const redisKey = `alert:${fingerprint}`;

  const exists = await redisClient.get(redisKey);
  if (exists) {
    logger.info({ service: alert.service, errorType: alert.errorType }, 'alert suppressed (duplicate)');
    await incrementSuppressionCounter(fingerprint);
    return;
  }

  // New incident — fire it, then lock the fingerprint
  await fireAlert(alert, fingerprint);

  // SET + EXPIRE atomically — avoids the crash-between-two-commands race condition
  await redisClient.set(
    redisKey,
    JSON.stringify({
      firedAt: Date.now(),
      service: alert.service,
      errorType: alert.errorType,
    }),
    "EX",
    DEDUP_TTL
  );

  const savedIncident = await createIncident(alert, fingerprint);

  await linkCausalIncidents(savedIncident);
}

// Step 6
async function createIncident(alert, fingerprint) {
  const db = getDb();

  const incident = {
    fingerprint,
    service: alert.service,
    errorType: alert.errorType,
    severity: alert.severity,
    message: alert.message,
    firstSeenAt: new Date(alert.timestamp),
    acknowledgedAt: null,
    resolvedAt: null,
    count: alert.count,
    traceIds: alert.traceIds || [],
    status: "open",
    createdAt: new Date(),
  };

  const result = await db.collection("incidents").insertOne(incident);

  return {
    _id: result.insertedId,
    ...incident,
  };
}

async function fireAlert(alert, fingerprint) {
  logger.warn({ service: alert.service, errorType: alert.errorType, severity: alert.severity }, 'ALERT fired');

  if (config.slackWebhookUrl) {
    try {
      await axios.post(config.slackWebhookUrl, {
        text: `🚨 *${alert.severity}* incident on *${alert.service}*\n> ${alert.message}\n${alert.count} occurrences in the last window.`,
      });
    } catch (err) {
      logger.error({ err: err.message }, 'Slack post failed');
    }
  } else {
    logger.debug('SLACK_WEBHOOK_URL not set; skipping Slack notification');
  }

  try {
    getIo().emit('new-incident', { ...alert, fingerprint });
  } catch (e) {}
}

module.exports = { processAlert, buildFingerprint };