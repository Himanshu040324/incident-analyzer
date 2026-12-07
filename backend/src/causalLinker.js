const { getDb } = require("./config/mongo");
const { esClient, SEARCH_INDEX } = require("./config/elasticsearch");
const logger = require("./logger");

const CAUSAL_WINDOW_MS = 5000;

// NOTE: this is a heuristic and is replaced in Phase 5 (topology-aware linking).
// For each trace on a new incident, find ERROR/CRITICAL logs from *other*
// services in the preceding window and link their latest incident to this one.
async function linkCausalIncidents(newIncident) {
  if (!newIncident) {
    logger.debug("causal: no incident received");
    return;
  }

  logger.debug(
    {
      incidentId: String(newIncident._id),
      service: newIncident.service,
      traceIds: newIncident.traceIds,
    },
    "causal: linking new incident",
  );

  const db = getDb();

  for (const traceId of newIncident.traceIds || []) {
    const { hits } = await esClient.search({
      index: SEARCH_INDEX,
      allow_no_indices: true,
      size: 50,
      sort: [{ timestamp: "asc" }],
      query: {
        bool: {
          must: [
            { term: { traceId } },
            { terms: { level: ["ERROR", "CRITICAL"] } },
          ],
          filter: [
            {
              range: {
                timestamp: {
                  gte: new Date(
                    new Date(newIncident.firstSeenAt).getTime() -
                      CAUSAL_WINDOW_MS,
                  ).toISOString(),
                  lt: newIncident.firstSeenAt,
                },
              },
            },
          ],
        },
      },
    });

    const upstreamErrors = hits.hits
      .map((hit) => hit._source)
      .filter((log) => log.service !== newIncident.service);

    logger.debug(
      { traceId, hits: hits.hits.length, upstream: upstreamErrors.length },
      "causal: trace searched",
    );

    for (const upstream of upstreamErrors) {
      const causeIncident = await db
        .collection("incidents")
        .findOne({ service: upstream.service }, { sort: { firstSeenAt: -1 } });

      if (!causeIncident) {
        logger.debug({ service: upstream.service }, "causal: no incident for upstream service");
        continue;
      }

      if (String(causeIncident._id) === String(newIncident._id)) continue;

      const result = await db.collection("incident_links").updateOne(
        {
          sourceIncidentId: causeIncident._id,
          targetIncidentId: newIncident._id,
          traceId,
        },
        {
          $setOnInsert: {
            sourceIncidentId: causeIncident._id,
            targetIncidentId: newIncident._id,
            traceId,
            delayMs:
              new Date(newIncident.firstSeenAt) - new Date(upstream.timestamp),
            createdAt: new Date(),
          },
        },
        { upsert: true },
      );

      logger.debug(
        { source: String(causeIncident._id), target: String(newIncident._id), inserted: result.upsertedCount },
        "causal: link processed",
      );
    }
  }
}

module.exports = { linkCausalIncidents };
