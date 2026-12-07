const { parseLogQuery, parseIncidentQuery, MAX_PAGE_SIZE } = require("../src/http/validate");

const bad = (fn) => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a validation error");
};

describe("parseLogQuery", () => {
  test("defaults", () => {
    expect(parseLogQuery({})).toEqual({
      page: 1, size: 50, offset: 0, service: undefined, level: undefined, q: undefined, from: undefined, to: undefined,
    });
  });

  test("accepts valid filters and normalises level and dates", () => {
    const r = parseLogQuery({ service: "payment-service", level: "error", from: "2026-01-01", to: "2026-01-02T00:00:00Z", q: "timeout", size: "20", page: "3" });
    expect(r).toMatchObject({ service: "payment-service", level: "ERROR", size: 20, page: 3, offset: 40, q: "timeout" });
    expect(r.from).toBe("2026-01-01T00:00:00.000Z");
  });

  test.each([
    [{ size: "0" }], [{ size: "201" }], [{ size: "-5" }], [{ size: "abc" }], [{ size: "1.5" }],
    [{ page: "0" }], [{ page: "x" }],
    [{ level: "LOUD" }],
    [{ service: "a b" }], [{ service: "x".repeat(101) }], [{ service: '{"$ne":1}' }],
    [{ from: "yesterday-ish" }], [{ to: "nope" }],
    [{ from: "2026-02-01", to: "2026-01-01" }],
    [{ q: "x".repeat(201) }],
    [{ level: ["ERROR", "WARN"] }], // ?level=ERROR&level=WARN
    [{ service: { $ne: "x" } }], // ?service[$ne]=x
  ])("rejects %j with a 400 invalid_query", (query) => {
    const err = bad(() => parseLogQuery(query));
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_query");
  });

  test("the largest allowed size is exactly the cap", () => {
    expect(parseLogQuery({ size: String(MAX_PAGE_SIZE) }).size).toBe(MAX_PAGE_SIZE);
  });

  test("refuses to page past Elasticsearch's 10 000 result window", () => {
    expect(bad(() => parseLogQuery({ size: "200", page: "51" })).status).toBe(400);
    expect(parseLogQuery({ size: "200", page: "50" }).offset).toBe(9800);
  });

  test("an empty parameter counts as absent", () => {
    expect(parseLogQuery({ level: "", size: "" }).size).toBe(50);
  });
});

describe("parseIncidentQuery", () => {
  test("defaults to open incidents, 50 per page", () => {
    expect(parseIncidentQuery({})).toEqual({ page: 1, limit: 50, offset: 0, status: "open" });
  });

  test.each(["open", "acknowledged", "resolved", "all"])("accepts status=%s", (status) => {
    expect(parseIncidentQuery({ status }).status).toBe(status);
  });

  test("limit and page work", () => {
    expect(parseIncidentQuery({ limit: "10", page: "2" })).toMatchObject({ limit: 10, offset: 10 });
  });

  test.each([[{ status: "closed" }], [{ limit: "500" }], [{ limit: "0" }], [{ page: "-1" }], [{ status: ["open", "all"] }]])(
    "rejects %j",
    (query) => {
      expect(bad(() => parseIncidentQuery(query)).status).toBe(400);
    },
  );
});
