const { MongoClient } = require('mongodb');
const client = new MongoClient('mongodb://localhost:27017');
let db;

async function connectMongo() {
  await client.connect();
  db = client.db('incident-analyzer');
  console.log('✅ Connected to MongoDB');
  return db;
}

function getDb() {
  if (!db) throw new Error('MongoDB not initialized — call connectMongo() first');
  return db;
}

module.exports = { connectMongo, getDb };