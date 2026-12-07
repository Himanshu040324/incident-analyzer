const fs = require("fs");
const path = require("path");
const config = require("./env");
const { createTopology } = require("../topology");

// The topology file lives at the repo root so the simulator reads the very same one.
const file = path.resolve(config.causal.topologyPath);
const topology = createTopology(JSON.parse(fs.readFileSync(file, "utf8")));

module.exports = topology;
