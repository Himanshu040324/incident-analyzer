// Entry point: anomaly detector (Kafka -> incidents).   npm run detector
const { ensureTopics } = require("../config/ensureTopics");
const detector = require("../anomalyDetector");
const { runService } = require("../lifecycle");

runService("detector", {
  start: async () => {
    await ensureTopics();
    await detector.run();
  },
  stop: () => detector.stop(),
});
