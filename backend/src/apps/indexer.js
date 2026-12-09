// Entry point: Kafka -> Elasticsearch indexer.   npm run indexer
const { ensureTopics } = require("../config/ensureTopics");
const indexer = require("../indexer");
const { runService } = require("../lifecycle");

runService("indexer", {
  start: async () => {
    await ensureTopics();
    await indexer.run();
  },
  stop: () => indexer.stop(),
});
