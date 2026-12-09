// Pure helpers for the daily log indices and their retention policy.

// Daily index for a log, derived from the log's own timestamp (UTC), never from "now":
// a replayed message must land in the same index so its deterministic _id overwrites
// the earlier copy instead of duplicating it in a different index.
function indexNameFor(prefix, timestamp) {
  const d = new Date(timestamp);
  const pad = (n) => String(n).padStart(2, "0");
  return `${prefix}-${d.getUTCFullYear()}.${pad(d.getUTCMonth() + 1)}.${pad(d.getUTCDate())}`;
}

// Delete-only ILM policy. min_age counts from index creation, so an index is removed
// `days` after its first document arrived.
function buildIlmPolicy(days) {
  return { phases: { delete: { min_age: `${days}d`, actions: { delete: {} } } } };
}

function buildIndexTemplate({ prefix, policyName, mappings }) {
  return {
    index_patterns: [`${prefix}-*`],
    priority: 200,
    template: {
      settings: {
        number_of_shards: 1,
        number_of_replicas: 0, // single-node dev cluster; avoids a permanently yellow status
        "index.lifecycle.name": policyName,
      },
      mappings,
    },
  };
}

module.exports = { indexNameFor, buildIlmPolicy, buildIndexTemplate };
