const { MongoClient } = require("mongodb");

const client = new MongoClient("mongodb://localhost:27017");

let db;

async function connectMongo() {
  await client.connect();

  db = client.db("incident-analyzer");

  // Create index for causal links
  await db.collection("incident_links").createIndex(
    {
      sourceIncidentId: 1,
      targetIncidentId: 1,
      traceId: 1,
    },
    {
      unique: true,
    }
  );

  console.log("✅ Connected to MongoDB");

  return db;
}

function getDb() {
  if (!db)
    throw new Error("MongoDB not initialized — call connectMongo() first");

  return db;
}

module.exports = { connectMongo, getDb };