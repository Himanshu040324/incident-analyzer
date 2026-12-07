const express = require("express");
const logger = require("../logger");
const { ObjectId } = require("mongodb");
const { getDb } = require("../config/mongo");
const { validateObjectId } = require("../middleware/validateObjectId");
const { transitionIncident } = require("../incidentLifecycle");
const redisClient = require("../config/redis");

const { esClient, SEARCH_INDEX } = require("../config/elasticsearch");

const router = express.Router();

// GET /api/incidents — active incidents panel
router.get("/incidents", async (req, res) => {
  try {
    const db = getDb();

    const incidents = await db
      .collection("incidents")
      .find({ status: "open" })
      .sort({ createdAt: -1 })
      .toArray();

    res.json(incidents);
  } catch (err) {
    logger.error({ err }, "Request failed");
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// GET /api/incidents/:id — detail drawer
router.get("/incidents/:id", validateObjectId(), async (req, res) => {
  try {
    const db = getDb();

    const incident = await db.collection("incidents").findOne({
      _id: req.objectId,
    });

    if (!incident) {
      return res.status(404).json({ error: "Not found", code: "not_found" });
    }

    const suppressedCount = await redisClient.get(
      `suppressed:${incident.fingerprint}`,
    );

    res.json({
      ...incident,
      suppressedCount: Number(suppressedCount || 0),
    });
  } catch (err) {
    logger.error({ err }, "Request failed");
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// PATCH /api/incidents/:id   body: { "action": "acknowledge" | "resolve" }
//   400 invalid id / action, 404 unknown incident, 409 not allowed from current status
router.patch("/incidents/:id", validateObjectId(), async (req, res) => {
  try {
    const result = await transitionIncident(
      getDb().collection("incidents"),
      req.objectId,
      req.body?.action,
    );

    if (result.ok) return res.json(result.incident);

    switch (result.code) {
      case "invalid_action":
        return res.status(400).json({
          error: 'action must be "acknowledge" or "resolve"',
          code: "invalid_action",
        });
      case "not_found":
        return res.status(404).json({ error: "Not found", code: "not_found" });
      default:
        return res.status(409).json({
          error: `Cannot ${req.body.action} from status "${result.status}"`,
          code: "conflict",
        });
    }
  } catch (err) {
    logger.error({ err }, "Request failed");
    res.status(500).json({ error: "Internal Server Error" });
  }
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
    res.status(500).json({ error: "Internal Server Error" });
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
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// GET /api/analytics/summary
router.get("/analytics/summary", async (req, res) => {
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

    // Total suppressed alerts from Redis
    let cursor = "0";
    let totalSuppressed = 0;

    do {
      const [nextCursor, keys] = await redisClient.scan(
        cursor,
        "MATCH",
        "suppressed:*",
        "COUNT",
        100,
      );

      cursor = nextCursor;

      if (keys.length > 0) {
        const values = await redisClient.mget(keys);

        totalSuppressed += values.reduce(
          (sum, value) => sum + Number(value || 0),
          0,
        );
      }
    } while (cursor !== "0");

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

    res.json({
      totalToday,
      avgMttr: Math.round(mttrAgg[0]?.avgMttr || 0),
      totalSuppressed,
      servicesMonitored,
    });
  } catch (err) {
    logger.error({ err }, "Summary Error:");
    res.status(500).json({
      error: "Internal Server Error",
    });
  }
});

// GET /api/incidents/:id/graph
router.get("/incidents/:id/graph", validateObjectId(), async (req, res) => {
  try {
    const db = getDb();
    const startId = req.objectId;

    // Verify incident exists
    const startIncident = await db.collection("incidents").findOne({
      _id: startId,
    });

    if (!startIncident) {
      return res.status(404).json({
        error: "Incident not found",
        code: "not_found",
      });
    }

    const visited = new Set([String(startId)]);
    const queue = [startId];

    const edges = [];
    const edgeSet = new Set();

    // Breadth-First Search (BFS)
    while (queue.length) {
      const currentId = queue.shift();

      const links = await db
        .collection("incident_links")
        .find({
          $or: [
            { sourceIncidentId: currentId },
            { targetIncidentId: currentId },
          ],
        })
        .toArray();

      for (const link of links) {
        const edgeKey = `${link.sourceIncidentId}-${link.targetIncidentId}`;

        if (!edgeSet.has(edgeKey)) {
          edgeSet.add(edgeKey);
          edges.push(link);
        }

        for (const neighborId of [
          link.sourceIncidentId,
          link.targetIncidentId,
        ]) {
          const id = String(neighborId);

          if (!visited.has(id)) {
            visited.add(id);
            queue.push(neighborId);
          }
        }
      }
    }

    const nodes = await db
      .collection("incidents")
      .find({
        _id: {
          $in: [...visited].map((id) => new ObjectId(id)),
        },
      })
      .toArray();

    // Sort chronologically
    nodes.sort(
      (a, b) => new Date(a.firstSeenAt) - new Date(b.firstSeenAt)
    );

    // Root cause = node with no incoming edge
    const incoming = new Set(
      edges.map((e) => String(e.targetIncidentId))
    );

    const rootNode =
      nodes.find((n) => !incoming.has(String(n._id))) ||
      startIncident;

    res.json({
      nodes: nodes.map((n) => ({
        id: String(n._id),
        service: n.service,
        errorType: n.errorType,
        severity: n.severity,
        status: n.status,
        count: n.count,
        firstSeenAt: n.firstSeenAt,
      })),

      edges: edges.map((e) => ({
        source: String(e.sourceIncidentId),
        target: String(e.targetIncidentId),
        traceId: e.traceId,
        delayMs: e.delayMs,
      })),

      rootId: String(rootNode._id),
    });
  } catch (err) {
    logger.error({ err }, "Graph API Error:");

    res.status(500).json({
      error: "Failed to build incident graph",
    });
  }
});

module.exports = router;
