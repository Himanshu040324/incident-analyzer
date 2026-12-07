const request = require("supertest");
const { ObjectId } = require("mongodb");
const { createFakeCollection } = require("./helpers/fakes");

let mockIncidents;

// Replace the real infrastructure clients; the routes get fakes.
jest.mock("../src/config/mongo", () => ({
  getDb: () => ({ collection: () => mockIncidents }),
}));
jest.mock("../src/config/redis", () => ({ get: jest.fn().mockResolvedValue("3") }));
jest.mock("../src/config/elasticsearch", () => ({ esClient: {}, SEARCH_INDEX: "logs-*" }));
jest.mock("../src/logger", () => ({ debug() {}, info() {}, warn() {}, error() {} }));

const { createApp } = require("../src/app");
const app = createApp();

const seed = (over = {}) => ({
  _id: new ObjectId(),
  fingerprint: "fp",
  service: "svc",
  severity: "WARNING",
  status: "open",
  count: 6,
  createdAt: new Date(),
  ...over,
});

beforeEach(() => {
  mockIncidents = createFakeCollection();
});

describe("PATCH /api/incidents/:id", () => {
  test("parses the JSON body and acknowledges an open incident", async () => {
    const inc = seed();
    mockIncidents.docs.push(inc);

    const res = await request(app).patch(`/api/incidents/${inc._id}`).send({ action: "acknowledge" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("acknowledged");
    expect(res.body.acknowledgedAt).toBeTruthy();
  });

  test("acknowledge then resolve", async () => {
    const inc = seed();
    mockIncidents.docs.push(inc);
    await request(app).patch(`/api/incidents/${inc._id}`).send({ action: "acknowledge" });
    const res = await request(app).patch(`/api/incidents/${inc._id}`).send({ action: "resolve" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("resolved");
  });

  test("resolving an open incident is a 409 conflict", async () => {
    const inc = seed();
    mockIncidents.docs.push(inc);
    const res = await request(app).patch(`/api/incidents/${inc._id}`).send({ action: "resolve" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("conflict");
  });

  test("double-click: two concurrent acknowledges -> one 200, one 409", async () => {
    const inc = seed();
    mockIncidents.docs.push(inc);
    const send = () => request(app).patch(`/api/incidents/${inc._id}`).send({ action: "acknowledge" });
    const [a, b] = await Promise.all([send(), send()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
  });

  test("invalid action -> 400", async () => {
    const inc = seed();
    mockIncidents.docs.push(inc);
    const res = await request(app).patch(`/api/incidents/${inc._id}`).send({ action: "nuke" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_action");
  });

  test("missing body -> 400, not a 500", async () => {
    const inc = seed();
    mockIncidents.docs.push(inc);
    const res = await request(app).patch(`/api/incidents/${inc._id}`);
    expect(res.status).toBe(400);
  });

  test("malformed id -> 400, not a 500", async () => {
    const res = await request(app).patch("/api/incidents/not-an-id").send({ action: "acknowledge" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_id");
  });

  test("unknown incident -> 404", async () => {
    const res = await request(app).patch(`/api/incidents/${new ObjectId()}`).send({ action: "acknowledge" });
    expect(res.status).toBe(404);
  });
});

describe("GET /api/incidents/:id", () => {
  test("returns the incident with its suppressed count", async () => {
    const inc = seed();
    mockIncidents.docs.push(inc);
    const res = await request(app).get(`/api/incidents/${inc._id}`);
    expect(res.status).toBe(200);
    expect(res.body.suppressedCount).toBe(3);
  });

  test("malformed id -> 400", async () => {
    expect((await request(app).get("/api/incidents/xyz")).status).toBe(400);
  });

  test("unknown id -> 404", async () => {
    expect((await request(app).get(`/api/incidents/${new ObjectId()}`)).status).toBe(404);
  });
});

describe("GET /api/incidents/:id/graph", () => {
  test("malformed id -> 400", async () => {
    expect((await request(app).get("/api/incidents/xyz/graph")).status).toBe(400);
  });

  test("unknown id -> 404", async () => {
    expect((await request(app).get(`/api/incidents/${new ObjectId()}/graph`)).status).toBe(404);
  });
});
