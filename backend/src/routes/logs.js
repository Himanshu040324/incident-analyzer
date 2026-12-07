const express = require('express');
const logger = require("../logger");
const { esClient, SEARCH_INDEX } = require('../config/elasticsearch');
const router = express.Router();

// GET /api/logs?service=payment-service&level=ERROR&from=...&to=...&q=timeout
router.get('/logs', async (req, res) => {
  const { service, level, from, to, q, size = 50 } = req.query;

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

  try {
    const result = await esClient.search({
      index: SEARCH_INDEX,
      ignore_unavailable: true,
      allow_no_indices: true,
      size: Number(size),
      sort: [{ timestamp: 'desc' }],
      query: {
        bool: { must, filter },
      },
    });

    res.json({
      total: result.hits.total.value,
      logs: result.hits.hits.map(hit => hit._source),
    });
  } catch (err) {
    logger.error({ err }, "Request failed");
    res.status(500).json({ error: 'Search failed' });
  }
});

module.exports = router;