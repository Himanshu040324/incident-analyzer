// Wires the pure linker (causalCore.js) to Elasticsearch and MongoDB.
const config = require("./config/env");
const topology = require("./config/topology");
const logger = require("./logger");
const { getDb } = require("./config/mongo");
const { esClient, SEARCH_INDEX } = require("./config/elasticsearch");
const { createCausalLinker } = require("./causalCore");

// ERROR/CRITICAL logs of one trace in [from, to), oldest first.
async function searchTraceErrors(traceId, { from, to }) {
  const { hits } = await esClient.search({
    index: SEARCH_INDEX,
    allow_no_indices: true,
    ignore_unavailable: true,
    size: 100,
    sort: [{ timestamp: "asc" }],
    query: {
      bool: {
        filter: [
          { term: { traceId } },
          { terms: { level: ["ERROR", "CRITICAL"] } },
          { range: { timestamp: { gte: new Date(from).toISOString(), lt: new Date(to).toISOString() } } },
        ],
      },
    },
  });
  return hits.hits.map((h) => h._source);
}

// Incidents of the given services whose active interval (first seen .. last seen),
// widened to [from, to], overlaps. Incidents saved without lastSeenAt use firstSeenAt.
async function findIncidents({ services, from, to, excludeId }) {
  const query = {
    service: { $in: services },
    firstSeenAt: { $lte: new Date(to) },
    $or: [
      { lastSeenAt: { $gte: new Date(from) } },
      { lastSeenAt: { $exists: false }, firstSeenAt: { $gte: new Date(from) } },
    ],
  };
  if (excludeId) query._id = { $ne: excludeId };
  return getDb().collection("incidents").find(query).toArray();
}

const links = {
  listByTarget: (targetId) => getDb().collection("incident_links").find({ targetIncidentId: targetId }).toArray(),
  deleteMany: (ids) => getDb().collection("incident_links").deleteMany({ _id: { $in: ids } }),
  async upsert(link) {
    const key = {
      sourceIncidentId: link.sourceIncidentId,
      targetIncidentId: link.targetIncidentId,
      traceId: link.traceId,
    };
    await getDb()
      .collection("incident_links")
      .updateOne(key, { $set: { delayMs: link.delayMs }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
  },
};

const linker = createCausalLinker({
  topology,
  searchTraceErrors,
  findIncidents,
  links,
  config: config.causal,
  logger,
});

module.exports = { linkCausalIncidents: linker.linkIncident };
