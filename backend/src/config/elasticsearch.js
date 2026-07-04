const { Client } = require('@elastic/elasticsearch');

const esClient = new Client({ node: 'http://localhost:9200' });

const INDEX_NAME = 'logs';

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
    console.log(`✅ Created index "${INDEX_NAME}" with mapping`);
  } else {
    console.log(`ℹ️  Index "${INDEX_NAME}" already exists`);
  }
}

module.exports = { esClient, INDEX_NAME, ensureIndex };