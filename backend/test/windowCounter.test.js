const RedisMock = require("ioredis-mock");
const { createWindowCounter, eventTime, createMemoryWindowStore, createRedisWindowStore, buildAlert } = require("../src/windowCounter");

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
    const broken = { eval: async () => { throw new Error("READONLY"); } };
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

// ---- event time (open item 8) ----------------------------------------------------------------

const at = (ms) => new Date(ms).toISOString();
const T0 = Date.parse("2026-12-10T10:00:00.000Z");

describe.each(Object.keys(stores))("event-time window (%s store)", (storeName) => {
  // processing clock far AFTER the events: a backlog being read after downtime
  const make = (opts = {}, clock = makeClock(T0 + 3_600_000)) =>
    createWindowCounter({ store: stores[storeName](), windowMs: 60000, threshold: 5, now: clock.now, ...opts });

  test("BACKLOG: errors spread over minutes do not burst, however fast they are read", async () => {
    const c = make(); // processing time never moves: all read in the same instant
    const results = [];
    for (let i = 0; i < 20; i++) results.push(await c.record("svc", err({ timestamp: at(T0 + i * 30_000) })));
    expect(results.map((r) => r.exceeded).every((x) => x === false)).toBe(true);
    expect(Math.max(...results.map((r) => r.entries.length))).toBe(3); // at most 3 within any 60 s
  });

  test("a real burst in the backlog still counts as one", async () => {
    const c = make();
    let r;
    for (let i = 0; i < 6; i++) r = await c.record("svc", err({ timestamp: at(T0 + i * 1000) }));
    expect(r.exceeded).toBe(true);
    expect(r.time).toBe(T0 + 5000);
    expect(r.timeSource).toBe("event");
  });

  test("an out-of-order error inside the window counts", async () => {
    const c = make({ threshold: 2 });
    await c.record("svc", err({ timestamp: at(T0 + 10_000) }));
    await c.record("svc", err({ timestamp: at(T0 + 20_000) }));
    const r = await c.record("svc", err({ timestamp: at(T0 + 5_000) })); // arrives last, happened first
    expect(r.late).toBe(false);
    expect(r.exceeded).toBe(true);
    expect(r.entries.map((e) => e.time)).toEqual([T0 + 5_000, T0 + 10_000, T0 + 20_000]); // oldest first
  });

  test("LATE: an error older than the window behind the high-water mark is not added and never fires", async () => {
    const c = make({ threshold: 0 });
    await c.record("svc", err({ timestamp: at(T0 + 120_000) }));
    const r = await c.record("svc", err({ timestamp: at(T0) }));
    expect(r.late).toBe(true);
    expect(r.exceeded).toBe(false);
    expect(r.entries).toHaveLength(1);
  });

  test("the window boundary is inclusive at exactly windowMs behind the mark", async () => {
    const c = make({ threshold: 9 });
    await c.record("svc", err({ timestamp: at(T0 + 60_000) }));
    const r = await c.record("svc", err({ timestamp: at(T0) }));
    expect(r.late).toBe(false);
    expect(r.entries).toHaveLength(2);
  });

  test("a newer error prunes entries that fell out of the window", async () => {
    const c = make({ threshold: 9 });
    await c.record("svc", err({ timestamp: at(T0) }));
    await c.record("svc", err({ timestamp: at(T0 + 30_000) }));
    const r = await c.record("svc", err({ timestamp: at(T0 + 75_000) }));
    expect(r.entries.map((e) => e.time)).toEqual([T0 + 30_000, T0 + 75_000]);
  });

  test("the high-water mark is per service", async () => {
    const c = make({ threshold: 9 });
    await c.record("a", err({ timestamp: at(T0 + 600_000) }));
    const r = await c.record("b", err({ timestamp: at(T0) }));
    expect(r.late).toBe(false);
  });

  test("FUTURE: a timestamp ahead of the clock is clamped, so it can't silence the service", async () => {
    const clock = makeClock(T0);
    const c = make({ threshold: 1, maxFutureSkewMs: 5000 }, clock);
    const future = await c.record("svc", err({ timestamp: at(T0 + 3_600_000) })); // one bad clock, an hour ahead
    expect(future.time).toBe(T0 + 5000);
    expect(future.timeSource).toBe("clamped");
    const r = await c.record("svc", err({ timestamp: at(T0 + 100) })); // honest clocks keep counting
    expect(r.late).toBe(false);
    expect(r.exceeded).toBe(true);
  });

  test("a missing or unparseable timestamp falls back to processing time", async () => {
    const c = make({ threshold: 9 }, makeClock(T0));
    expect((await c.record("svc", err())).timeSource).toBe("processing");
    const r = await c.record("svc", err({ timestamp: "not a date" }));
    expect(r.timeSource).toBe("processing");
    expect(r.time).toBe(T0);
  });

  test("IDEMPOTENT with event time: a redelivered message keeps one entry at the same time", async () => {
    const c = make({ threshold: 9 });
    const m = err({ id: "2-55", timestamp: at(T0 + 1234) });
    await c.record("svc", m);
    const r = await c.record("svc", m);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].time).toBe(T0 + 1234);
  });
});

describe("eventTime", () => {
  test.each([
    ["an ISO timestamp", "2026-12-10T10:00:01.000Z", { time: T0 + 1000, source: "event" }],
    ["undefined", undefined, { time: T0, source: "processing" }],
    ["a number (not a string)", 12345, { time: T0, source: "processing" }],
    ["garbage", "yesterday-ish", { time: T0, source: "processing" }],
    ["just inside the skew", "2026-12-10T10:00:05.000Z", { time: T0 + 5000, source: "event" }],
    ["past the skew", "2026-12-10T10:00:05.001Z", { time: T0 + 5000, source: "clamped" }],
  ])("%s", (_, ts, expected) => {
    expect(eventTime(ts, T0, 5000)).toEqual(expected);
  });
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

  test("EVIDENCE: traces come from errors of the same type as the one that fired (item 31)", () => {
    const es = [
      { time: 1, message: "Upstream payment-service failed", traceId: "u1", level: "ERROR" },
      { time: 2, message: "Inventory reservation conflict", traceId: "n1", level: "ERROR" },
      { time: 3, message: "Upstream payment-service failed", traceId: "u2", level: "ERROR" },
      { time: 4, message: "Order validation failed: invalid SKU", traceId: "n2", level: "ERROR" },
    ];
    const a = buildAlert("order-service", { message: "Upstream payment-service failed" }, es);
    expect(a.traceIds).toEqual(["u1", "u2"]);
    expect(a.traces.map((t) => t.traceId)).toEqual(["u1", "u2"]);
    expect(a.count).toBe(4); // the window still counts every error of the service
  });

  test("EVIDENCE: the type match uses the normalised message (numbers and ids ignored)", () => {
    const es = [
      { time: 1, message: "Timeout after 3021ms", traceId: "a", level: "ERROR" },
      { time: 2, message: "Other thing", traceId: "b", level: "ERROR" },
      { time: 3, message: "Timeout after 2987ms", traceId: "c", level: "ERROR" },
    ];
    expect(buildAlert("s", { message: "Timeout after 15ms" }, es).traceIds).toEqual(["a", "c"]);
  });

  test("EVIDENCE: still the last five when there are more of the same type", () => {
    const es = Array.from({ length: 9 }, (_, i) => ({ time: i, message: i % 3 ? "m" : "other", traceId: `t${i}`, level: "ERROR" }));
    expect(buildAlert("s", { message: "m" }, es).traceIds).toEqual(["t2", "t4", "t5", "t7", "t8"]);
  });

  test("EVIDENCE: falls back to every entry when none has the firing type", () => {
    const es = [{ time: 1, message: "x", traceId: "t1", level: "ERROR" }];
    expect(buildAlert("s", { message: "y" }, es).traceIds).toEqual(["t1"]);
  });

  test("uses the provided timestamp", () => {
    const a = buildAlert("svc", { message: "m" }, entries(["ERROR"]), "2026-01-01T00:00:00.000Z");
    expect(a.timestamp).toBe("2026-01-01T00:00:00.000Z");
  });
});
