const { createWindowCounter, buildAlert } = require("../src/windowCounter");

function makeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

const err = (over = {}) => ({ message: "boom", traceId: "t1", level: "ERROR", ...over });

describe("createWindowCounter", () => {
  test("does not exceed until entries are strictly greater than threshold", () => {
    const clock = makeClock();
    const c = createWindowCounter({ windowMs: 60000, threshold: 5, now: clock.now });

    const results = [];
    for (let i = 0; i < 6; i++) results.push(c.record("svc", err()).exceeded);

    expect(results).toEqual([false, false, false, false, false, true]);
  });

  test("keeps exceeding on every further error while the window is full", () => {
    const clock = makeClock();
    const c = createWindowCounter({ windowMs: 60000, threshold: 2, now: clock.now });
    c.record("svc", err());
    c.record("svc", err());
    expect(c.record("svc", err()).exceeded).toBe(true);
    expect(c.record("svc", err()).exceeded).toBe(true);
  });

  test("prunes entries older than the window", () => {
    const clock = makeClock();
    const c = createWindowCounter({ windowMs: 1000, threshold: 2, now: clock.now });
    c.record("svc", err());
    c.record("svc", err());
    clock.advance(1001);

    const r = c.record("svc", err());
    expect(r.entries).toHaveLength(1);
    expect(r.exceeded).toBe(false);
  });

  test("keeps an entry exactly windowMs old (boundary is inclusive)", () => {
    const clock = makeClock();
    const c = createWindowCounter({ windowMs: 1000, threshold: 5, now: clock.now });
    c.record("svc", err());
    clock.advance(1000);
    expect(c.record("svc", err()).entries).toHaveLength(2);
  });

  test("drops an entry one millisecond past the window", () => {
    const clock = makeClock();
    const c = createWindowCounter({ windowMs: 1000, threshold: 5, now: clock.now });
    c.record("svc", err());
    clock.advance(1001);
    expect(c.record("svc", err()).entries).toHaveLength(1);
  });

  test("tracks each service independently", () => {
    const clock = makeClock();
    const c = createWindowCounter({ windowMs: 60000, threshold: 2, now: clock.now });
    for (let i = 0; i < 3; i++) c.record("a", err());
    const b = c.record("b", err());

    expect(b.exceeded).toBe(false);
    expect(c.size("a")).toBe(3);
    expect(c.size("b")).toBe(1);
  });

  test("size is 0 for an unknown service", () => {
    const c = createWindowCounter({ windowMs: 1000, threshold: 1 });
    expect(c.size("nope")).toBe(0);
  });

  test("records message, traceId and level on each entry", () => {
    const clock = makeClock(42);
    const c = createWindowCounter({ windowMs: 1000, threshold: 5, now: clock.now });
    const { entries } = c.record("svc", err({ message: "m", traceId: "tx", level: "CRITICAL" }));
    expect(entries[0]).toEqual({ time: 42, message: "m", traceId: "tx", level: "CRITICAL" });
  });

  test("a window that fully expires resets the count", () => {
    const clock = makeClock();
    const c = createWindowCounter({ windowMs: 1000, threshold: 1, now: clock.now });
    c.record("svc", err());
    expect(c.record("svc", err()).exceeded).toBe(true);
    clock.advance(5000);
    expect(c.record("svc", err()).exceeded).toBe(false);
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

  test("uses the provided timestamp", () => {
    const a = buildAlert("svc", { message: "m" }, entries(["ERROR"]), "2026-01-01T00:00:00.000Z");
    expect(a.timestamp).toBe("2026-01-01T00:00:00.000Z");
  });
});
