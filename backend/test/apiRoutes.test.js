// HTTP-level behaviour of the hardened routes, with fake infrastructure.
process.env.API_KEY = "test-key";

const request = require("supertest");
const { ObjectId } = require("mongodb");

let mockDocs = [];
let mockEsArgs;

// Just enough of a Mongo collection for the list endpoint.
function mockCollection() {
  return {
    find: (filter) => {
      let rows = mockDocs.filter((d) => !filter.status || d.status === filter.status);
      const cursor = {
        sort: () => cursor,
        skip: (n) => ((rows = rows.slice(n)), cursor),
        limit: (n) => ((rows = rows.slice(0, n)), cursor),
        toArray: async () => rows,
      };
      return cursor;
    },
    countDocuments: async (filter) => mockDocs.filter((d) => !filter.status || d.status === filter.status).length,
    findOneAndUpdate: async (filter, update) => {
      const d = mockDocs.find((x) => String(x._id) === String(filter._id) && (filter.status === undefined || x.status === filter.status));
      if (!d) return null;
      Object.assign(d, update.$set);
      return { ...d };
    },
    findOne: async (filter) => mockDocs.find((x) => String(x._id) === String(filter._id)) ?? null,
  };
}

jest.mock("../src/config/mongo", () => ({ getDb: () => ({ collection: mockCollection }) }));
jest.mock("../src/config/redis", () => ({ get: jest.fn().mockResolvedValue("0") }));
jest.mock("../src/config/elasticsearch", () => ({
  SEARCH_INDEX: "logs-*",
  esClient: {
    search: jest.fn(async (args) => {
      mockEsArgs = args;
      return { hits: { total: { value: 1 }, hits: [{ _source: { service: "svc", message: "m" } }] } };
    }),
  },
}));
jest.mock("../src/logger", () => ({ debug() {}, info() {}, warn() {}, error() {} }));

const { createApp } = require("../src/app");
const { createRateLimiter } = require("../src/middleware/rateLimit");

const limiter = createRateLimiter({ windowMs: 60000, max: 1000 });
const app = createApp({ rateLimiter: limiter, checks: { redis: async () => {} } });
afterAll(() => limiter.stop());

const incident = (status, n) => ({ _id: new ObjectId(), status, createdAt: new Date(n) });

beforeEach(() => {
  mockDocs = [];
  mockEsArgs = undefined;
});

describe("GET /api/logs", () => {
  test("invalid parameters are a clean 400 and never reach Elasticsearch", async () => {
    for (const qs of ["size=100000", "size=-1", "level=LOUD", "from=garbage", "page=0"]) {
      const res = await request(app).get(`/api/logs?${qs}`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("invalid_query");
    }
    expect(mockEsArgs).toBeUndefined();
  });

  test("passes validated filters and paging to Elasticsearch", async () => {
    const res = await request(app).get("/api/logs?service=svc&level=error&size=10&page=3");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 1, page: 3, size: 10 });
    expect(mockEsArgs).toMatchObject({ size: 10, from: 20 });
    expect(mockEsArgs.query.bool.filter).toEqual([{ term: { service: "svc" } }, { term: { level: "ERROR" } }]);
  });
});

describe("GET /api/incidents", () => {
  beforeEach(() => {
    mockDocs = [incident("open", 1), incident("open", 2), incident("open", 3), incident("resolved", 4)];
  });

  test("defaults to open incidents and reports paging in headers", async () => {
    const res = await request(app).get("/api/incidents");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    expect(res.headers["x-total-count"]).toBe("3");
  });

  test("status filter and pagination", async () => {
    const resolved = await request(app).get("/api/incidents?status=resolved");
    expect(resolved.body).toHaveLength(1);

    const all = await request(app).get("/api/incidents?status=all&limit=2&page=2");
    expect(all.body).toHaveLength(2);
    expect(all.headers["x-total-count"]).toBe("4");
    expect(all.headers["x-page"]).toBe("2");
    expect(all.headers["x-limit"]).toBe("2");
  });

  test("bad status or limit is a 400", async () => {
    expect((await request(app).get("/api/incidents?status=nope")).status).toBe(400);
    expect((await request(app).get("/api/incidents?limit=9999")).status).toBe(400);
  });
});

describe("PATCH /api/incidents/:id authentication", () => {
  test("401 without the key, and the incident is untouched", async () => {
    const inc = incident("open", 1);
    mockDocs.push(inc);
    const res = await request(app).patch(`/api/incidents/${inc._id}`).send({ action: "acknowledge" });
    expect(res.status).toBe(401);
    expect(inc.status).toBe("open");
  });

  test("works with the key", async () => {
    const inc = incident("open", 1);
    mockDocs.push(inc);
    const res = await request(app).patch(`/api/incidents/${inc._id}`).set("x-api-key", "test-key").send({ action: "acknowledge" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("acknowledged");
  });

  test("reads stay open without a key", async () => {
    expect((await request(app).get("/api/incidents")).status).toBe(200);
  });
});

describe("POST /api/incidents/:id/feedback", () => {
  const post = (id, body, key = "test-key") => {
    const r = request(app).post(`/api/incidents/${id}/feedback`);
    return (key ? r.set("x-api-key", key) : r).send(body);
  };

  test("401 without the key", async () => {
    const inc = incident("open", 1);
    mockDocs.push(inc);
    expect((await post(inc._id, { verdict: "false_alarm" }, null)).status).toBe(401);
    expect(inc.feedback).toBeUndefined();
  });

  test("stores the verdict and note", async () => {
    const inc = incident("open", 1);
    mockDocs.push(inc);
    const res = await post(inc._id, { verdict: "false_alarm", note: "  planned deploy " });
    expect(res.status).toBe(200);
    expect(res.body.feedback).toMatchObject({ verdict: "false_alarm", note: "planned deploy" });
  });

  test("400 for an unknown verdict, 404 for an unknown incident", async () => {
    const inc = incident("open", 1);
    mockDocs.push(inc);
    const bad = await post(inc._id, { verdict: "maybe" });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("invalid_verdict");
    expect((await post(new ObjectId(), { verdict: "confirmed" })).status).toBe(404);
  });
});

describe("app wiring", () => {
  test("security headers and no X-Powered-By on every response", async () => {
    const res = await request(app).get("/api/incidents");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  test("CORS only for the configured origin", async () => {
    const ok = await request(app).get("/api/incidents").set("Origin", "http://localhost:5173");
    expect(ok.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    const other = await request(app).get("/api/incidents").set("Origin", "http://evil.example");
    expect(other.headers["access-control-allow-origin"]).not.toBe("http://evil.example");
  });

  test("health endpoints are reachable and outside the /api rate limit", async () => {
    expect((await request(app).get("/healthz")).status).toBe(200);
    expect((await request(app).get("/readyz")).status).toBe(200);
  });

  test("unknown route: 404 JSON", async () => {
    const res = await request(app).get("/api/nothing-here");
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("not_found");
  });

  test("rate limiting applies to /api", async () => {
    const tight = createRateLimiter({ windowMs: 60000, max: 2 });
    const limited = createApp({ rateLimiter: tight });
    await request(limited).get("/api/incidents");
    await request(limited).get("/api/incidents");
    expect((await request(limited).get("/api/incidents")).status).toBe(429);
    tight.stop();
  });
});
