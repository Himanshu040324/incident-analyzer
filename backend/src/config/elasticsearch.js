const { Client } = require('@elastic/elasticsearch');
const config = require('./env');
const logger = require('../logger');

const esClient = new Client({ node: config.elasticsearch.node });

const INDEX_NAME = config.elasticsearch.index;

const indexMapping = {
  mappings: {
    properties: {
      service:     { type: 'keyword' },   // exact match + aggregations
      level:       { type: 'keyword' },   // ERROR/WARN/INFO — exact filter
      message:     { type: 'text' },      // full-text searchable
      timestamp:   { type: 'date' },      // enables range queries
      traceId:     { type: 'keyword' },
      requestId:   { type: 'keyword' },
      environment: { type: 'keyword' },
      metadata: {
        properties: {
          host:    { type: 'keyword' },
          region:  { type: 'keyword' },
          version: { type: 'keyword' },
        }
      }
    }
  }
};

async function ensureIndex() {
  const exists = await esClient.indices.exists({ index: INDEX_NAME });
  if (!exists) {
    await esClient.indices.create({ index: INDEX_NAME, ...indexMapping });
    logger.info(`Created index "${INDEX_NAME}" with mapping`);
  } else {
    logger.info(`Index "${INDEX_NAME}" already exists`);
  }
}

module.exports = { esClient, INDEX_NAME, ensureIndex };