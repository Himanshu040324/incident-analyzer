const express = require("express");
const { esClient, SEARCH_INDEX } = require("../config/elasticsearch");
const { parseLogQuery } = require("../http/validate");

const router = express.Router();

// GET /api/logs?service=payment-service&level=ERROR&from=...&to=...&q=timeout&size=50&page=1
//   size 1..200 (default 50), page >= 1; page * size may not exceed 10 000.
//   400 on any invalid parameter. Errors are handled by the central error handler.
router.get("/logs", async (req, res) => {
  const { page, size, offset, service, level, q, from, to } = parseLogQuery(req.query);

  const must = [];
  const filter = [];

  if (service) filter.push({ term: { service } });
  if (level) filter.push({ term: { level } });
  if (from || to) {
    filter.push({
      range: {
        timestamp: {
          ...(from && { gte: from }),
          ...(to && { lte: to }),
        },
      },
    });
  }
  if (q) must.push({ match: { message: q } });

  const result = await esClient.search({
    index: SEARCH_INDEX,
    ignore_unavailable: true,
    allow_no_indices: true,
    from: offset,
    size,
    sort: [{ timestamp: "desc" }],
    query: { bool: { must, filter } },
  });

  res.json({
    total: result.hits.total.value,
    page,
    size,
    logs: result.hits.hits.map((hit) => hit._source),
  });
});

module.exports = router;
