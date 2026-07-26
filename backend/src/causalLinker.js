const { getDb } = require("./config/mongo");
const { esClient, INDEX_NAME } = require("./config/elasticsearch");

const CAUSAL_WINDOW_MS = 5000;

// async function linkCausalIncidents(newIncident) {

//   // Safety check
//   if (!newIncident) return;

//   const db = getDb();

//   for (const traceId of newIncident.traceIds || []) {

//     // Search only relevant logs
//     const { hits } = await esClient.search({
//       index: INDEX_NAME,
//       size: 50,
//       sort: [{ timestamp: "asc" }],
//       query: {
//         bool: {
//           must: [
//             { term: { traceId } },
//             { terms: { level: ["ERROR", "CRITICAL"] } },
//           ],
//           filter: [
//             {
//               range: {
//                 timestamp: {
//                   gte: new Date(
//                     new Date(newIncident.firstSeenAt).getTime() - CAUSAL_WINDOW_MS
//                   ).toISOString(),
//                   lt: newIncident.firstSeenAt,
//                 },
//               },
//             },
//           ],
//         },
//       },
//     });

//     const upstreamErrors = hits.hits
//       .map((hit) => hit._source)
//       .filter((log) => log.service !== newIncident.service);

//     for (const upstream of upstreamErrors) {

//       const causeIncident = await db.collection("incidents").findOne(
//         { service: upstream.service },
//         { sort: { firstSeenAt: -1 } }
//       );

//       if (
//         causeIncident &&
//         String(causeIncident._id) !== String(newIncident._id)
//       ) {
//         await db.collection("incident_links").updateOne(
//           {
//             sourceIncidentId: causeIncident._id,
//             targetIncidentId: newIncident._id,
//             traceId,
//           },
//           {
//             $setOnInsert: {
//               sourceIncidentId: causeIncident._id,
//               targetIncidentId: newIncident._id,
//               traceId,
//               delayMs:
//                 new Date(newIncident.firstSeenAt) -
//                 new Date(upstream.timestamp),
//               createdAt: new Date(),
//             },
//           },
//           { upsert: true }
//         );
//       }
//     }
//   }
// }

async function linkCausalIncidents(newIncident) {
  // Safety check
  if (!newIncident) {
    console.log("[CAUSAL] No incident received.");
    return;
  }

  console.log("\n==============================");
  console.log("[CAUSAL] New Incident");
  console.log("Incident ID :", String(newIncident._id));
  console.log("Service     :", newIncident.service);
  console.log("Trace IDs   :", newIncident.traceIds);
  console.log("First Seen  :", newIncident.firstSeenAt);
  console.log("==============================\n");

  const db = getDb();

  for (const traceId of newIncident.traceIds || []) {
    console.log(`[CAUSAL] Searching traceId: ${traceId}`);

    // Search only relevant logs
    const { hits } = await esClient.search({
      index: INDEX_NAME,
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

    console.log(`[CAUSAL] Elasticsearch hits: ${hits.hits.length}`);

    const upstreamErrors = hits.hits
      .map((hit) => hit._source)
      .filter((log) => log.service !== newIncident.service);

    console.log(
      `[CAUSAL] Upstream errors after filtering: ${upstreamErrors.length}`,
    );

    for (const upstream of upstreamErrors) {
      console.log(`[CAUSAL] Candidate upstream service: ${upstream.service}`);

      const causeIncident = await db
        .collection("incidents")
        .findOne({ service: upstream.service }, { sort: { firstSeenAt: -1 } });

      if (!causeIncident) {
        console.log(`[CAUSAL] No incident found for ${upstream.service}`);
        continue;
      }

      console.log(`[CAUSAL] Found incident: ${causeIncident._id}`);

      if (String(causeIncident._id) === String(newIncident._id)) {
        console.log("[CAUSAL] Same incident. Skipping.");
        continue;
      }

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

      console.log(
        `[CAUSAL] Link created -> matched=${result.matchedCount}, inserted=${result.upsertedCount}`,
      );
    }
  }

  console.log("[CAUSAL] Finished linking.\n");
}

module.exports = { linkCausalIncidents };
