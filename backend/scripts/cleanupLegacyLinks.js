// Remove incidents and links left over from the pre-topology linker (plan items 1 and 15).
//
//   node scripts/cleanupLegacyLinks.js                         dry run: counts only, changes nothing
//   node scripts/cleanupLegacyLinks.js --apply --backup=DIR    back up to DIR, then delete
//   node scripts/cleanupLegacyLinks.js --restore=FILE          put a backup back
//
// "Legacy" = incidents created before Phase 5a. They are recognised by having no `linkedAt`
// field at all: every incident created since then gets `linkedAt` (null until the link sweeper
// has processed it). Their links were made by the old "latest incident ever" heuristic, and
// some later links point at them because old incidents never closed and kept absorbing new
// bursts. Both join unrelated incidents in root-cause graphs, so every link touching a legacy
// incident goes too. Uses MONGO_URI / MONGO_DB like the backend.
const fs = require("fs");
const path = require("path");
const { MongoClient, BSON } = require("mongodb");

const { EJSON } = BSON;
const config = require("../src/config/env");

const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")).map(([k, v]) => [k, v ?? true]),
);

async function main() {
  const client = await new MongoClient(config.mongo.uri).connect();
  const db = client.db(config.mongo.dbName);
  const incidents = db.collection("incidents");
  const links = db.collection("incident_links");
  try {
    if (args.restore) return await restore(incidents, links, args.restore);

    const legacy = await incidents.find({ linkedAt: { $exists: false } }).toArray();
    const ids = legacy.map((x) => x._id);
    const touching = { $or: [{ sourceIncidentId: { $in: ids } }, { targetIncidentId: { $in: ids } }] };
    const legacyLinks = await links.find(touching).toArray();
    const open = legacy.filter((x) => x.status !== "resolved").length;
    const range = legacy.length
      ? `${legacy.map((x) => x.createdAt).sort((a, b) => a - b)[0].toISOString()} .. ${legacy.map((x) => x.createdAt).sort((a, b) => b - a)[0].toISOString()}`
      : "-";
    console.log(`database ${config.mongo.dbName}: ${await incidents.countDocuments()} incidents, ${await links.countDocuments()} links`);
    console.log(`legacy incidents (no linkedAt): ${legacy.length}, not resolved: ${open}, created ${range}`);
    console.log(`links touching them: ${legacyLinks.length}`);

    if (!args.apply) return console.log("dry run: nothing changed (add --apply --backup=DIR to delete)");
    if (!legacy.length) return console.log("nothing to delete");
    if (!args.backup) throw new Error("--apply needs --backup=DIR: the deletion is only reversible through that file");

    fs.mkdirSync(args.backup, { recursive: true });
    const file = path.join(args.backup, `legacy-links-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, EJSON.stringify({ db: config.mongo.dbName, incidents: legacy, links: legacyLinks }, { relaxed: false }));
    const check = EJSON.parse(fs.readFileSync(file, "utf8"), { relaxed: false });
    if (check.incidents.length !== legacy.length || check.links.length !== legacyLinks.length) throw new Error("backup file does not read back; nothing deleted");
    console.log(`backup written and read back: ${file}`);

    const delLinks = await links.deleteMany({ _id: { $in: legacyLinks.map((l) => l._id) } });
    const delIncidents = await incidents.deleteMany({ _id: { $in: ids } });
    console.log(`deleted ${delIncidents.deletedCount} incidents and ${delLinks.deletedCount} links`);
    console.log(`now: ${await incidents.countDocuments()} incidents, ${await links.countDocuments()} links`);
  } finally {
    await client.close();
  }
}

async function restore(incidents, links, file) {
  const data = EJSON.parse(fs.readFileSync(file, "utf8"), { relaxed: false });
  // ordered:false + duplicate errors ignored, so a partial or repeated restore is safe
  const put = async (col, docs) => {
    if (!docs.length) return 0;
    try {
      return (await col.insertMany(docs, { ordered: false })).insertedCount;
    } catch (err) {
      if (err.code === 11000 || err.writeErrors) return err.result?.insertedCount ?? err.insertedCount ?? 0;
      throw err;
    }
  };
  console.log(`restored ${await put(incidents, data.incidents)} incidents and ${await put(links, data.links)} links from ${file}`);
}

main().catch((e) => {
  console.error("failed:", e.message);
  process.exit(1);
});
