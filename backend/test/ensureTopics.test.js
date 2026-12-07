jest.mock("../src/logger", () => ({ debug() {}, info() {}, warn() {}, error() {} }));
const { planTopics } = require("../src/config/ensureTopics");

const wanted = [
  { topic: "logs.raw", numPartitions: 3 },
  { topic: "logs.dlq", numPartitions: 1 },
];

test("everything missing -> create both", () => {
  expect(planTopics(wanted, new Map()).missing.map((t) => t.topic)).toEqual(["logs.raw", "logs.dlq"]);
});

test("only the absent topic is created", () => {
  const r = planTopics(wanted, new Map([["logs.raw", 3]]));
  expect(r.missing.map((t) => t.topic)).toEqual(["logs.dlq"]);
  expect(r.underPartitioned).toEqual([]);
});

test("an existing topic with fewer partitions than configured is reported", () => {
  const r = planTopics(wanted, new Map([["logs.raw", 1], ["logs.dlq", 1]]));
  expect(r.missing).toEqual([]);
  expect(r.underPartitioned).toEqual([{ topic: "logs.raw", have: 1, want: 3 }]);
});

test("more partitions than configured is fine", () => {
  expect(planTopics(wanted, new Map([["logs.raw", 6], ["logs.dlq", 1]])).underPartitioned).toEqual([]);
});
