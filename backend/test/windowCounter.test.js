const RedisMock = require("ioredis-mock");
const { createWindowCounter, createMemoryWindowStore, createRedisWindowStore, buildAlert } = require("../src/windowCounter");

function makeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

let seq = 0;
// Each call is a distinct Kafka message unless an id is passed explicitly.
const err = (over = {}) => ({ id: `0-${seq++}`, message: "boom", traceId: "t1", level: "ERROR", ...over });

const sharedRedis = new RedisMock(); // one connection; each test gets its own key prefix
const stores = {
  memory: () => createMemoryWindowStore(),
  redis: () => createRedisWindowStore(sharedRedis, { keyPrefix: `w${Math.random()}:` }),
};

describe.each(Object.keys(stores))("createWindowCounter (%s store)", (storeName) => {
  const make = (opts, clock) => createWindowCounter({ store: stores[storeName](), now: clock.now, ...opts });

  test("does not exceed until entries are strictly greater than threshold", async () => {
    const c = make({ windowMs: 60000, threshold: 5 }, makeClock());
    const results = [];
    for (let i = 0; i < 6; i++) results.push((await c.record("svc", err())).exceeded);
    expect(results).toEqual([false, false, false, false, false, true]);
  });

  test("keeps exceeding on every further error while the window is full", async () => {
    const c = make({ windowMs: 60000, threshold: 2 }, makeClock());
    await c.record("svc", err());
    await c.record("svc", err());
    expect((await c.record("svc", err())).exceeded).toBe(true);
    expect((await c.record("svc", err())).exceeded).toBe(true);
  });

  test("prunes entries older than the window", async () => {
    const clock = makeClock();
    const c = make({ windowMs: 1000, threshold: 2 }, clock);
    await c.record("svc", err());
    await c.record("svc", err());
    clock.advance(1001);
    const r = await c.record("svc", err());
    expect(r.entries).toHaveLength(1);
    expect(r.exceeded).toBe(false);
  });

  test("keeps an entry exactly windowMs old (boundary is inclusive)", async () => {
    const clock = makeClock();
    const c = make({ windowMs: 1000, threshold: 5 }, clock);
    await c.record("svc", err());
    clock.advance(1000);
    expect((await c.record("svc", err())).entries).toHaveLength(2);
  });

  test("drops an entry one millisecond past the window", async () => {
    const clock = makeClock();
    const c = make({ windowMs: 1000, threshold: 5 }, clock);
    await c.record("svc", err());
    clock.advance(1001);
    expect((await c.record("svc", err())).entries).toHaveLength(1);
  });

  test("tracks each service independently", async () => {
    const c = make({ windowMs: 60000, threshold: 2 }, makeClock());
    for (let i = 0; i < 3; i++) await c.record("a", err());
    const b = await c.record("b", err());
    expect(b.exceeded).toBe(false);
    expect(b.entries).toHaveLength(1);
  });

  test("returns message, traceId, level and the event time on each entry", async () => {
    const c = make({ windowMs: 1000, threshold: 5 }, makeClock(42));
    const { entries } = await c.record("svc", err({ id: "0-7", message: "m", traceId: "tx", level: "CRITICAL" }));
    expect(entries[0]).toEqual({ id: "0-7", time: 42, message: "m", traceId: "tx", level: "CRITICAL" });
  });

  test("entries come back oldest first", async () => {
    const clock = makeClock();
    const c = make({ windowMs: 60000, threshold: 99 }, clock);
    await c.record("svc", err({ traceId: "first" }));
    clock.advance(10);
    await c.record("svc", err({ traceId: "second" }));
    clock.advance(10);
    const { entries } = await c.record("svc", err({ traceId: "third" }));
    expect(entries.map((e) => e.traceId)).toEqual(["first", "second", "third"]);
  });

  test("a window that fully expires resets the count", async () => {
    const clock = makeClock();
    const c = make({ windowMs: 1000, threshold: 1 }, clock);
    await c.record("svc", err());
    expect((await c.record("svc", err())).exceeded).toBe(true);
    clock.advance(5000);
    expect((await c.record("svc", err())).exceeded).toBe(false);
  });

  test("IDEMPOTENT: the same Kafka message delivered twice is counted once", async () => {
    const c = make({ windowMs: 60000, threshold: 1 }, makeClock());
    const dup = err({ id: "0-100" });
    await c.record("svc", dup);
    const again = await c.record("svc", dup); // redelivery
    expect(again.entries).toHaveLength(1);
    expect(again.exceeded).toBe(false);
  });

  test("entries without an id are all counted", async () => {
    const c = make({ windowMs: 60000, threshold: 99 }, makeClock());
    await c.record("svc", { message: "m", traceId: "t", level: "ERROR" });
    const r = await c.record("svc", { message: "m", traceId: "t", level: "ERROR" });
    expect(r.entries).toHaveLength(2);
  });
});

describe("redis window store: shared, durable state", () => {
  test("a second detector process (new store, same Redis) sees the first one's entries", async () => {
    const redis = new RedisMock();
    const clock = makeClock();
    const mk = () => createWindowCounter({ store: createRedisWindowStore(redis), windowMs: 60000, threshold: 3, now: clock.now });

    const first = mk();
    for (let i = 0; i < 3; i++) await first.record("svc", err());

    // "restart": brand-new counter and store objects, nothing in memory
    const restarted = mk();
    const r = await restarted.record("svc", err());
    expect(r.entries).toHaveLength(4);
    expect(r.exceeded).toBe(true);
  });

  test("sets an expiry so idle services don't leak keys", async () => {
    const redis = new RedisMock();
    const c = createWindowCounter({ store: createRedisWindowStore(redis, { keyPrefix: "k:" }), windowMs: 5000, threshold: 1, now: Date.now });
    await c.record("svc", err());
    const ttl = await redis.pttl("k:svc");
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(10000);
  });

  test("propagates a Redis failure instead of swallowing it (so Kafka redelivers)", async () => {
    const broken = {
      multi: () => ({
        zremrangebyscore() { return this; }, zadd() { return this; }, zrange() { return this; }, pexpire() { return this; },
        exec: async () => [[new Error("READONLY")], [null], [null, []], [null]],
      }),
    };
    const c = createWindowCounter({ store: createRedisWindowStore(broken), windowMs: 1000, threshold: 1 });
    await expect(c.record("svc", err())).rejects.toThrow("READONLY");
  });
});

describe("the log's own timestamp travels with each window entry", () => {
  for (const name of Object.keys(stores)) {
    test(`(${name} store)`, async () => {
      const c = createWindowCounter({ store: stores[name](), windowMs: 60000, threshold: 9, now: makeClock(5000).now });
      const { entries } = await c.record("svc", err({ timestamp: "2026-12-07T10:00:00.250Z" }));
      expect(entries[0].timestamp).toBe("2026-12-07T10:00:00.250Z");
    });
  }
});

describe("buildAlert", () => {
  const entries = (levels) =>
    levels.map((level, i) => ({ time: i, message: "m", traceId: `t${i}`, level }));

  test("severity is WARNING when there are only ERROR entries", () => {
    const a = buildAlert("svc", { message: "m" }, entries(["ERROR", "ERROR"]));
    expect(a.severity).toBe("WARNING");
  });

  test("severity escalates to CRITICAL if any entry is CRITICAL", () => {
    const a = buildAlert("svc", { message: "m" }, entries(["ERROR", "CRITICAL", "ERROR"]));
    expect(a.severity).toBe("CRITICAL");
  });

  test("count is the number of entries in the window", () => {
    const a = buildAlert("svc", { message: "m" }, entries(["ERROR", "ERROR", "ERROR"]));
    expect(a.count).toBe(3);
  });

  test("traceIds are the last five entries only", () => {
    const a = buildAlert("svc", { message: "m" }, entries(Array(8).fill("ERROR")));
    expect(a.traceIds).toEqual(["t3", "t4", "t5", "t6", "t7"]);
  });

  test("uses the triggering log's message as errorType and message", () => {
    const a = buildAlert("svc", { message: "DB timeout" }, entries(["ERROR"]));
    expect(a.errorType).toBe("DB timeout");
    expect(a.message).toBe("DB timeout");
    expect(a.service).toBe("svc");
  });

  test("traces record when each trace failed, using the log's own timestamp", () => {
    const es = [
      { time: 1, message: "m", traceId: "t1", level: "ERROR", timestamp: "2026-12-07T10:00:00.100Z" },
      { time: 2, message: "m", traceId: "t2", level: "ERROR", timestamp: "2026-12-07T10:00:00.200Z" },
    ];
    expect(buildAlert("svc", { message: "m" }, es).traces).toEqual([
      { traceId: "t1", timestamp: "2026-12-07T10:00:00.100Z" },
      { traceId: "t2", timestamp: "2026-12-07T10:00:00.200Z" },
    ]);
  });

  test("traces fall back to the processing time when a log carried no timestamp", () => {
    const es = [{ time: Date.parse("2026-12-07T10:00:00.000Z"), message: "m", traceId: "t1", level: "ERROR" }];
    expect(buildAlert("svc", { message: "m" }, es).traces).toEqual([{ traceId: "t1", timestamp: "2026-12-07T10:00:00.000Z" }]);
  });

  test("traces are limited to the last five, like traceIds", () => {
    const es = Array.from({ length: 8 }, (_, i) => ({ time: i, message: "m", traceId: `t${i}`, level: "ERROR" }));
    expect(buildAlert("svc", { message: "m" }, es).traces.map((t) => t.traceId)).toEqual(["t3", "t4", "t5", "t6", "t7"]);
  });

  test("uses the provided timestamp", () => {
    const a = buildAlert("svc", { message: "m" }, entries(["ERROR"]), "2026-01-01T00:00:00.000Z");
    expect(a.timestamp).toBe("2026-01-01T00:00:00.000Z");
  });
});
