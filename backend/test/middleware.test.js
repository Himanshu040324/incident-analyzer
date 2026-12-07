const express = require("express");
const request = require("supertest");
const { requireApiKey } = require("../src/middleware/apiKey");
const { createRateLimiter } = require("../src/middleware/rateLimit");
const { securityHeaders } = require("../src/middleware/securityHeaders");
const { createHealthRouter } = require("../src/http/health");
const { createTtlCache } = require("../src/http/ttlCache");
const { createErrorHandler, notFoundHandler, ApiError } = require("../src/http/errors");
const { recordSuppressed, sumSuppressed } = require("../src/suppressedCounter");
const RedisMock = require("ioredis-mock");

const silent = { error() {}, warn() {}, info() {}, debug() {} };

describe("requireApiKey", () => {
  const app = (key) => {
    const a = express();
    a.patch("/x", requireApiKey(key), (req, res) => res.json({ ok: true }));
    return a;
  };

  test("401 without a key or with a wrong one", async () => {
    const missing = await request(app("s3cret")).patch("/x");
    expect(missing.status).toBe(401);
    expect(missing.body.code).toBe("unauthorized");
    expect((await request(app("s3cret")).patch("/x").set("x-api-key", "nope")).status).toBe(401);
    expect((await request(app("s3cret")).patch("/x").set("x-api-key", "s3cret!")).status).toBe(401);
  });

  test("passes with the right key", async () => {
    expect((await request(app("s3cret")).patch("/x").set("x-api-key", "s3cret")).status).toBe(200);
  });

  test("is a no-op when no key is configured (development)", async () => {
    expect((await request(app(null)).patch("/x")).status).toBe(200);
  });
});

describe("rate limiter", () => {
  function setup(max) {
    let t = 1000;
    const limiter = createRateLimiter({ windowMs: 1000, max, now: () => t });
    const a = express();
    a.use(limiter);
    a.get("/x", (req, res) => res.json({}));
    return { a, limiter, tick: (ms) => (t += ms) };
  }

  test("allows max requests per window, then 429 with Retry-After", async () => {
    const { a, limiter } = setup(2);
    expect((await request(a).get("/x")).status).toBe(200);
    expect((await request(a).get("/x")).status).toBe(200);
    const blocked = await request(a).get("/x");
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe("rate_limited");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    limiter.stop();
  });

  test("the budget resets after the window", async () => {
    const { a, limiter, tick } = setup(1);
    expect((await request(a).get("/x")).status).toBe(200);
    expect((await request(a).get("/x")).status).toBe(429);
    tick(1001);
    expect((await request(a).get("/x")).status).toBe(200);
    limiter.stop();
  });

  test("clients are counted separately", async () => {
    const limiter = createRateLimiter({ windowMs: 1000, max: 1, keyOf: (req) => req.get("x-client") });
    const a = express();
    a.use(limiter);
    a.get("/x", (req, res) => res.json({}));
    expect((await request(a).get("/x").set("x-client", "a")).status).toBe(200);
    expect((await request(a).get("/x").set("x-client", "b")).status).toBe(200);
    expect((await request(a).get("/x").set("x-client", "a")).status).toBe(429);
    limiter.stop();
  });
});

describe("securityHeaders", () => {
  test("sets the headers and hides the framework", async () => {
    const a = express();
    a.use(securityHeaders);
    a.get("/x", (req, res) => res.json({}));
    const res = await request(a).get("/x");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("central error handler", () => {
  const app = () => {
    const a = express();
    a.use(express.json());
    a.get("/boom", async () => {
      throw new Error("secret internals");
    });
    a.get("/bad", () => {
      throw new ApiError(400, "invalid_query", "nope");
    });
    a.post("/echo", (req, res) => res.json(req.body));
    a.use(notFoundHandler);
    a.use(createErrorHandler(silent));
    return a;
  };

  test("unknown routes: 404 { error, code }", async () => {
    const res = await request(app()).get("/nothing");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Not found", code: "not_found" });
  });

  test("unexpected errors: 500 without leaking the message (async handlers too)", async () => {
    const res = await request(app()).get("/boom");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal Server Error", code: "internal_error" });
  });

  test("ApiError keeps its status and code", async () => {
    const res = await request(app()).get("/bad");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "nope", code: "invalid_query" });
  });

  test("malformed JSON body: 400 invalid_json", async () => {
    const res = await request(app()).post("/echo").set("content-type", "application/json").send("{oops");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_json");
  });
});

describe("health endpoints", () => {
  const app = (checks, timeoutMs) => {
    const a = express();
    a.use(createHealthRouter({ checks, timeoutMs }));
    return a;
  };

  test("/healthz never looks at dependencies", async () => {
    const res = await request(app({ db: async () => { throw new Error("down"); } })).get("/healthz");
    expect(res.status).toBe(200);
  });

  test("/readyz is 200 when every dependency answers", async () => {
    const res = await request(app({ a: async () => {}, b: async () => {} })).get("/readyz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ready", dependencies: { a: "ok", b: "ok" } });
  });

  test("/readyz is 503 and names the dependency that is down", async () => {
    const res = await request(app({ a: async () => {}, kafka: async () => { throw new Error("ECONNREFUSED"); } })).get("/readyz");
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("not_ready");
    expect(res.body.dependencies.a).toBe("ok");
    expect(res.body.dependencies.kafka).toBe("down: ECONNREFUSED");
  });

  test("a hanging dependency times out instead of hanging the probe", async () => {
    const res = await request(app({ slow: () => new Promise(() => {}) }, 50)).get("/readyz");
    expect(res.status).toBe(503);
    expect(res.body.dependencies.slow).toBe("down: timeout");
  });
});

describe("ttl cache", () => {
  test("computes once per ttl and shares concurrent calls", async () => {
    let t = 0;
    let calls = 0;
    const get = createTtlCache(async () => ++calls, { ttlMs: 100, now: () => t });

    const [a, b] = await Promise.all([get(), get()]);
    expect([a, b, calls]).toEqual([1, 1, 1]);
    expect(await get()).toBe(1);

    t = 100;
    expect(await get()).toBe(2);
  });

  test("a failure is not cached", async () => {
    let n = 0;
    const get = createTtlCache(async () => {
      if (++n === 1) throw new Error("first fails");
      return "ok";
    }, { ttlMs: 1000 });
    await expect(get()).rejects.toThrow("first fails");
    expect(await get()).toBe("ok");
  });
});

describe("suppressed counter", () => {
  const HOUR = 3600 * 1000;

  test("sums the last 24 hourly buckets and ignores older ones", async () => {
    const redis = new RedisMock();
    await redis.flushall();
    const now = 100 * HOUR + 5;

    await recordSuppressed(redis, now);
    await recordSuppressed(redis, now);
    await recordSuppressed(redis, now - 23 * HOUR); // still inside the window
    await recordSuppressed(redis, now - 24 * HOUR); // just outside

    expect(await sumSuppressed(redis, now)).toBe(3);
    await redis.quit();
  });

  test("sets an expiry so old buckets clean themselves up", async () => {
    const redis = new RedisMock();
    await redis.flushall();
    await recordSuppressed(redis, 100 * HOUR);
    expect(await redis.ttl("suppressed:hour:100")).toBeGreaterThan(0);
    await redis.quit();
  });
});
