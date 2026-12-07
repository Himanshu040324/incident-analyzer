const express = require("express");
const logger = require("../logger");
const { ObjectId } = require("mongodb");
const { getDb } = require("../config/mongo");
const { validateObjectId } = require("../middleware/validateObjectId");
const { transitionIncident, recordFeedback } = require("../incidentLifecycle");
const { readDecisions } = require("../detectorDecisions");
const redisClient = require("../config/redis");
const config = require("../config/env");
const topology = require("../config/topology");
const { buildIncidentGraph } = require("../rootCause");
const { parseIncidentQuery } = require("../http/validate");
const { requireApiKey } = require("../middleware/apiKey");
const { createTtlCache } = require("../http/ttlCache");
const { sumSuppressed } = require("../suppressedCounter");

const { esClient, SEARCH_INDEX } = require("../config/elasticsearch");

const router = express.Router();

// GET /api/incidents?status=open|acknowledged|resolved|all&limit=50&page=1
//   Body: array of incidents, newest first. Paging info is in the headers
//   X-Total-Count, X-Page and X-Limit (so existing clients keep getting a plain array).
router.get("/incidents", async (req, res) => {
  const { page, limit, offset, status } = parseIncidentQuery(req.query);
  const collection = getDb().collection("incidents");
  const filter = status === "all" ? {} : { status };

  const [incidents, total] = await Promise.all([
    collection.find(filter).sort({ createdAt: -1 }).skip(offset).limit(limit).toArray(),
    collection.countDocuments(filter),
  ]);

  res.set({ "X-Total-Count": String(total), "X-Page": String(page), "X-Limit": String(limit) });
  res.json(incidents);
});

// GET /api/incidents/:id — detail drawer
router.get("/incidents/:id", validateObjectId(), async (req, res) => {
  const incident = await getDb().collection("incidents").findOne({ _id: req.objectId });
  if (!incident) {
    return res.status(404).json({ error: "Not found", code: "not_found" });
  }

  const suppressedCount = await redisClient.get(`suppressed:${incident.fingerprint}`);
  res.json({ ...incident, suppressedCount: Number(suppressedCount || 0) });
});

// PATCH /api/incidents/:id   body: { "action": "acknowledge" | "resolve" }   header: x-api-key
//   401 missing/invalid key, 400 invalid id / action, 404 unknown incident,
//   409 not allowed from current status
router.patch("/incidents/:id", requireApiKey(config.api.apiKey), validateObjectId(), async (req, res) => {
  const result = await transitionIncident(getDb().collection("incidents"), req.objectId, req.body?.action);

  if (result.ok) return res.json(result.incident);

  switch (result.code) {
    case "invalid_action":
      return res.status(400).json({ error: 'action must be "acknowledge" or "resolve"', code: "invalid_action" });
    case "not_found":
      return res.status(404).json({ error: "Not found", code: "not_found" });
    default:
      return res.status(409).json({
        error: `Cannot ${req.body.action} from status "${result.status}"`,
        code: "conflict",
      });
  }
});

// POST /api/incidents/:id/feedback   body: { "verdict": "false_alarm" | "confirmed", "note"?: string }
//   header: x-api-key. Stores the analyst's verdict on the incident (training signal for retraining).
router.post("/incidents/:id/feedback", requireApiKey(config.api.apiKey), validateObjectId(), async (req, res) => {
  const result = await recordFeedback(getDb().collection("incidents"), req.objectId, req.body?.verdict, req.body?.note);
  if (result.ok) return res.json(result.incident);
  if (result.code === "not_found") return res.status(404).json({ error: "Not found", code: "not_found" });
  return res.status(400).json({ error: 'verdict must be "false_alarm" or "confirmed"', code: "invalid_verdict" });
});

// GET /api/analytics/detector -> which detector is live, the shadow-mode scoreboard (rule vs model
// agreement) and how analysts judged the incidents so far.
router.get("/analytics/detector", async (req, res) => {
  const [decisions, feedback] = await Promise.all([
    readDecisions(redisClient),
    getDb()
      .collection("incidents")
      .aggregate([{ $match: { feedback: { $exists: true } } }, { $group: { _id: "$feedback.verdict", n: { $sum: 1 } } }])
      .toArray(),
  ]);
  res.json({
    mode: config.detector.mode,
    decisions,
    feedback: { false_alarm: 0, confirmed: 0, ...Object.fromEntries(feedback.map((f) => [f._id, f.n])) },
  });
});

// GET /api/analytics/mttr-trend
router.get("/analytics/mttr-trend", async (req, res) => {
  try {
    const db = getDb();

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const trend = await db
      .collection("incidents")
      .aggregate([
        {
          $match: {
            status: "resolved",
            firstSeenAt: { $gte: sevenDaysAgo },
          },
        },
        {
          $project: {
            service: 1,
            day: {
              $dateToString: {
                format: "%Y-%m-%d",
                date: "$firstSeenAt",
              },
            },
            mttrMinutes: {
              $divide: [
                {
                  $subtract: ["$resolvedAt", "$firstSeenAt"],
                },
                60000,
              ],
            },
          },
        },
        {
          $group: {
            _id: {
              service: "$service",
              day: "$day",
            },
            avgMttr: {
              $avg: "$mttrMinutes",
            },
          },
        },
        {
          $sort: {
            "_id.day": 1,
          },
        },
      ])
      .toArray();

    res.json(trend);
  } catch (err) {
    logger.error({ err }, "MTTR Trend Error:");
    throw err; // central error handler answers 500 { error, code }
  }
});

// GET /api/analytics/leaderboard
router.get("/analytics/leaderboard", async (req, res) => {
  try {
    const db = getDb();

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const leaderboard = await db
      .collection("incidents")
      .aggregate([
        {
          $match: {
            createdAt: {
              $gte: sevenDaysAgo,
            },
          },
        },
        {
          $group: {
            _id: "$service",
            count: {
              $sum: 1,
            },
          },
        },
        {
          $sort: {
            count: -1,
          },
        },
      ])
      .toArray();

    res.json(leaderboard);
  } catch (err) {
    logger.error({ err }, "Leaderboard Error:");
    throw err;
  }
});

// GET /api/analytics/summary
// Recomputed at most every SUMMARY_CACHE_MS; concurrent requests share one computation.
async function computeSummary() {
  try {
    const db = getDb();

    // Start of today
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    // Last 7 days
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    // Total incidents created today
    const totalToday = await db.collection("incidents").countDocuments({
      createdAt: { $gte: startOfToday },
    });

    // Average MTTR of resolved incidents in last 7 days
    const mttrAgg = await db
      .collection("incidents")
      .aggregate([
        {
          $match: {
            status: "resolved",
            firstSeenAt: { $gte: sevenDaysAgo },
          },
        },
        {
          $project: {
            mttrMinutes: {
              $divide: [{ $subtract: ["$resolvedAt", "$firstSeenAt"] }, 60000],
            },
          },
        },
        {
          $group: {
            _id: null,
            avgMttr: { $avg: "$mttrMinutes" },
          },
        },
      ])
      .toArray();

    // Alerts suppressed as duplicates in the last 24 h: a handful of hourly counters
    // (maintained by the alert processor), not a scan over every key.
    const totalSuppressed = await sumSuppressed(redisClient);

    // Elasticsearch: unique services monitored
    const esAgg = await esClient.search({
      index: SEARCH_INDEX,
      allow_no_indices: true,
      size: 0,
      aggs: {
        services: {
          terms: {
            field: "service",
          },
        },
      },
    });

    const servicesMonitored =
      esAgg.aggregations?.services?.buckets?.length || 0;

    return {
      totalToday,
      avgMttr: Math.round(mttrAgg[0]?.avgMttr || 0),
      totalSuppressed,
      servicesMonitored,
    };
  } catch (err) {
    logger.error({ err }, "Summary Error:");
    throw err;
  }
}

const summary = createTtlCache(computeSummary, { ttlMs: config.api.summaryCacheMs });

router.get("/analytics/summary", async (req, res) => {
  res.json(await summary());
});

// GET /api/incidents/:id/graph
//   nodes, edges (one per cause -> effect pair), rootId, ranked rootCandidates
router.get("/incidents/:id/graph", validateObjectId(), async (req, res) => {
  try {
    const db = getDb();
    const startId = req.objectId;

    const startIncident = await db.collection("incidents").findOne({ _id: startId });
    if (!startIncident) {
      return res.status(404).json({ error: "Incident not found", code: "not_found" });
    }

    const graph = await buildIncidentGraph({
      startId,
      topology,
      maxNodes: config.causal.graphMaxNodes,
      loadLinks: (id) =>
        db
          .collection("incident_links")
          .find({ $or: [{ sourceIncidentId: id }, { targetIncidentId: id }] })
          .toArray(),
      loadIncidents: (ids) =>
        db
          .collection("incidents")
          .find({ _id: { $in: ids.map((id) => new ObjectId(id)) } })
          .toArray(),
    });

    res.json(graph);
  } catch (err) {
    logger.error({ err }, "Graph API Error:");
    throw err;
  }
});

module.exports = router;
