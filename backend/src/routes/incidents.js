const express = require('express');
const { getDb } = require('../config/mongo');
const redisClient = require('../config/redis');
const router = express.Router();

// GET /api/incidents — active incidents panel
router.get('/incidents', async (req, res) => {
  const db = getDb();
  const incidents = await db.collection('incidents')
    .find({ status: 'open' })
    .sort({ createdAt: -1 })
    .toArray();
  res.json(incidents);
});

// GET /api/incidents/:id — detail drawer
router.get('/incidents/:id', async (req, res) => {
  const { ObjectId } = require('mongodb');
  const db = getDb();
  const incident = await db.collection('incidents').findOne({ _id: new ObjectId(req.params.id) });
  if (!incident) return res.status(404).json({ error: 'Not found' });

  const suppressedCount = await redisClient.get(`suppressed:${incident.fingerprint}`);
  res.json({ ...incident, suppressedCount: Number(suppressedCount || 0) });
});

module.exports = router;