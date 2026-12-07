// MongoDB indexes, each justified by a query that runs in production.
// No explicit names: Mongo derives them from the keys, so re-running is a no-op
// and an index that already exists from an earlier version is not a conflict.
const INDEX_SPECS = {
  incidents: [
    // alertProcessor / recordRecurrence: { fingerprint, status: {$in} } sorted by createdAt desc
    { key: { fingerprint: 1, status: 1, createdAt: -1 } },
    // GET /api/incidents: { status: "open" } sorted by createdAt desc
    { key: { status: 1, createdAt: -1 } },
    // causalLinker: latest incident of a service, sorted by firstSeenAt desc
    { key: { service: 1, firstSeenAt: -1 } },
    // analytics summary / leaderboard: createdAt range
    { key: { createdAt: -1 } },
    // analytics mttr-trend / summary: { status: "resolved", firstSeenAt: >= x }
    { key: { status: 1, firstSeenAt: -1 } },
    // idle closer: { status: {$in: active}, lastSeenAt < cutoff }
    { key: { status: 1, lastSeenAt: 1 } },
    // link sweeper: { linkedAt: null, createdAt <= cutoff } sorted by createdAt
    { key: { linkedAt: 1, createdAt: 1 } },
  ],
  incident_links: [
    // one link per (source, target, trace); its prefix also serves "links where source = X"
    { key: { sourceIncidentId: 1, targetIncidentId: 1, traceId: 1 }, unique: true },
    // graph BFS: "links where target = X"
    { key: { targetIncidentId: 1 } },
  ],
};

async function ensureIndexes(db) {
  for (const [collection, specs] of Object.entries(INDEX_SPECS)) {
    await db.collection(collection).createIndexes(specs);
  }
}

module.exports = { INDEX_SPECS, ensureIndexes };
