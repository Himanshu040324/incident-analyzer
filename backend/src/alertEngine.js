// Production wiring for the alert pipeline. Logic lives in alertProcessor.js.
const axios = require("axios");
const config = require("./config/env");
const logger = require("./logger");
const redisClient = require("./config/redis");
const { getDb } = require("./config/mongo");
const { createEventPublisher } = require("./events");
const { linkCausalIncidents } = require("./causalLinker");
const { createNotifier } = require("./notifier");
const { createAlertProcessor } = require("./alertProcessor");
const { buildFingerprint } = require("./fingerprint");

const publishEvent = createEventPublisher({ redis: redisClient, logger });

const notify = createNotifier({
  slackWebhookUrl: config.slackWebhookUrl,
  httpPost: (url, body) => axios.post(url, body),
  publish: publishEvent,
  logger,
});

const { processAlert } = createAlertProcessor({
  redis: redisClient,
  getCollection: () => getDb().collection("incidents"),
  notify,
  linkIncident: linkCausalIncidents,
  logger,
  dedupTtlSeconds: config.detector.dedupTtlSeconds,
});

module.exports = { processAlert, buildFingerprint };
