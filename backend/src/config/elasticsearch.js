const { Client } = require("@elastic/elasticsearch");
const config = require("./env");
const logger = require("../logger");
const { indexNameFor, buildIlmPolicy, buildIndexTemplate } = require("../logIndex");

const esClient = new Client({ node: config.elasticsearch.node });

const INDEX_PREFIX = config.elasticsearch.index;
const SEARCH_INDEX = `${INDEX_PREFIX}-*`; // every daily index
const POLICY_NAME = `${INDEX_PREFIX}-retention`;
const TEMPLATE_NAME = `${INDEX_PREFIX}-template`;

const mappings = {
  properties: {
    service: { type: "keyword" }, // exact match + aggregations
    level: { type: "keyword" }, // ERROR/WARN/INFO: exact filter
    message: { type: "text" }, // full-text searchable
    timestamp: { type: "date" }, // enables range queries
    traceId: { type: "keyword" },
    requestId: { type: "keyword" },
    environment: { type: "keyword" },
    metadata: {
      properties: {
        host: { type: "keyword" },
        region: { type: "keyword" },
        version: { type: "keyword" },
      },
    },
  },
};

// Daily index for a log, e.g. logs-2026.12.07 (see logIndex.js for why it uses the log's own timestamp)
const logIndexFor = (log) => indexNameFor(INDEX_PREFIX, log.timestamp);

// Idempotent: installs the retention policy and the template that gives every
// daily index its mapping and policy. Indices themselves are created on first write.
async function ensureLogStorage() {
  await esClient.ilm.putLifecycle({ name: POLICY_NAME, policy: buildIlmPolicy(config.elasticsearch.retentionDays) });
  await esClient.indices.putIndexTemplate({
    name: TEMPLATE_NAME,
    ...buildIndexTemplate({ prefix: INDEX_PREFIX, policyName: POLICY_NAME, mappings }),
  });
  logger.info(
    { policy: POLICY_NAME, retentionDays: config.elasticsearch.retentionDays, pattern: SEARCH_INDEX },
    "Elasticsearch retention policy and index template installed",
  );

  // A plain index named exactly like the prefix is what versions before daily indices wrote to.
  if (await esClient.indices.exists({ index: INDEX_PREFIX })) {
    logger.warn(
      `legacy index "${INDEX_PREFIX}" exists. It is no longer searched or written, and it never expires. ` +
        `Delete it (DELETE /${INDEX_PREFIX}) or reindex it into a daily index.`,
    );
  }
}

module.exports = { esClient, SEARCH_INDEX, INDEX_PREFIX, logIndexFor, ensureLogStorage };
