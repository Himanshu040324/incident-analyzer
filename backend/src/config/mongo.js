const { MongoClient } = require("mongodb");
const config = require("./env");
const logger = require("../logger");

const client = new MongoClient(config.mongo.uri);

let db;

async function connectMongo() {
  await client.connect();

  db = client.db(config.mongo.dbName);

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

  logger.info("Connected to MongoDB");

  return db;
}

async function closeMongo() {
  await client.close();
  db = undefined;
}

function getDb() {
  if (!db)
    throw new Error("MongoDB not initialized — call connectMongo() first");

  return db;
}

module.exports = { connectMongo, closeMongo, getDb };
