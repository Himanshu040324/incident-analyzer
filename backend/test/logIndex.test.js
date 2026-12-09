const { indexNameFor, buildIlmPolicy, buildIndexTemplate } = require("../src/logIndex");

describe("indexNameFor", () => {
  test("formats a daily index from the log's timestamp", () => {
    expect(indexNameFor("logs", "2026-12-07T10:20:30.000Z")).toBe("logs-2026.12.07");
  });

  test("uses UTC, not local time (23:59 UTC stays on its own day)", () => {
    expect(indexNameFor("logs", "2026-03-09T23:59:59.999Z")).toBe("logs-2026.03.09");
    expect(indexNameFor("logs", "2026-03-10T00:00:00.000Z")).toBe("logs-2026.03.10");
  });

  test("zero-pads month and day", () => {
    expect(indexNameFor("logs", "2026-01-02T00:00:00Z")).toBe("logs-2026.01.02");
  });

  test("is deterministic: replaying a message lands in the same index", () => {
    const ts = "2026-12-07T10:20:30.000Z";
    expect(indexNameFor("logs", ts)).toBe(indexNameFor("logs", ts));
  });

  test("respects the configured prefix", () => {
    expect(indexNameFor("prod-logs", "2026-12-07T00:00:00Z")).toBe("prod-logs-2026.12.07");
  });
});

describe("buildIlmPolicy", () => {
  test("deletes indices after the configured number of days and does nothing else", () => {
    expect(buildIlmPolicy(7)).toEqual({ phases: { delete: { min_age: "7d", actions: { delete: {} } } } });
  });
});

describe("buildIndexTemplate", () => {
  const t = buildIndexTemplate({ prefix: "logs", policyName: "logs-retention", mappings: { properties: { a: { type: "keyword" } } } });

  test("matches every daily index but not a bare 'logs' index", () => {
    expect(t.index_patterns).toEqual(["logs-*"]);
  });

  test("attaches the retention policy and the mappings", () => {
    expect(t.template.settings["index.lifecycle.name"]).toBe("logs-retention");
    expect(t.template.mappings.properties.a).toBeDefined();
  });

  test("uses no replicas so a single node stays green", () => {
    expect(t.template.settings.number_of_replicas).toBe(0);
  });
});
