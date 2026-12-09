const { MongoClient } = require("mongodb");
const config = require("./env");
const logger = require("../logger");
const { ensureIndexes } = require("./indexes");

const client = new MongoClient(config.mongo.uri);

let db;

async function connectMongo() {
  await client.connect();

  db = client.db(config.mongo.dbName);

  await ensureIndexes(db);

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
