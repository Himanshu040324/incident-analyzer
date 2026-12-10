const { createDetector } = require("../src/detectorCore");
const { createWindowCounter, createMemoryWindowStore } = require("../src/windowCounter");
const { silentLogger } = require("./helpers/fakes");

const log = (over = {}) => ({ service: "payment-service", level: "ERROR", message: "boom", traceId: "t1", ...over });
let offset = 0;
const msg = (value) => ({ value: value === null ? null : Buffer.from(typeof value === "string" ? value : JSON.stringify(value)), partition: 0, offset: String(offset++) });

function setup({ threshold = 2, processAlert = jest.fn().mockResolvedValue() } = {}) {
  const windowCounter = createWindowCounter({ store: createMemoryWindowStore(), windowMs: 60000, threshold });
  const detector = createDetector({ windowCounter, processAlert, logger: silentLogger });
  return { detector, processAlert };
}

test("raises an alert once errors exceed the threshold", async () => {
  const { detector, processAlert } = setup({ threshold: 2 });
  await detector.handleMessage(msg(log()));
  await detector.handleMessage(msg(log()));
  expect(processAlert).not.toHaveBeenCalled();

  await detector.handleMessage(msg(log()));
  expect(processAlert).toHaveBeenCalledTimes(1);
  expect(processAlert.mock.calls[0][0]).toMatchObject({ service: "payment-service", count: 3, severity: "WARNING" });
});

test("the alert records when each trace failed (the log's timestamp, not processing time)", async () => {
  const { detector, processAlert } = setup({ threshold: 1 });
  await detector.handleMessage(msg(log({ traceId: "ta", timestamp: "2026-12-07T10:00:00.100Z" })));
  await detector.handleMessage(msg(log({ traceId: "tb", timestamp: "2026-12-07T10:00:00.350Z" })));
  expect(processAlert.mock.calls[0][0].traces).toEqual([
    { traceId: "ta", timestamp: "2026-12-07T10:00:00.100Z" },
    { traceId: "tb", timestamp: "2026-12-07T10:00:00.350Z" },
  ]);
});

describe("event time and stale alerts (open item 8)", () => {
  const T0 = Date.parse("2026-12-10T10:00:00.000Z");
  const at = (ms) => new Date(ms).toISOString();
  function timedSetup({ threshold = 2, nowMs, maxAlertAgeMs = 300000 } = {}) {
    const processAlert = jest.fn().mockResolvedValue();
    const logger = { ...silentLogger, info: jest.fn() };
    const now = () => nowMs.value;
    const windowCounter = createWindowCounter({ store: createMemoryWindowStore(), windowMs: 60000, threshold, now });
    const detector = createDetector({ windowCounter, processAlert, logger, maxAlertAgeMs, now });
    return { detector, processAlert, logger };
  }

  test("BACKLOG: a burst that is long over is not paged, counted as stale and logged once", async () => {
    const nowMs = { value: T0 + 3_600_000 }; // the detector is an hour behind
    const { detector, processAlert, logger } = timedSetup({ nowMs });
    for (let i = 0; i < 6; i++) await detector.handleMessage(msg(log({ timestamp: at(T0 + i * 100) })));
    expect(processAlert).not.toHaveBeenCalled();
    expect(detector.stats.stale).toBe(4); // errors 3..6 would have fired
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  test("BACKLOG: background errors spread over minutes neither page nor count as stale", async () => {
    const nowMs = { value: T0 + 3_600_000 };
    const { detector, processAlert } = timedSetup({ nowMs });
    for (let i = 0; i < 30; i++) await detector.handleMessage(msg(log({ timestamp: at(T0 + i * 40_000) })));
    expect(processAlert).not.toHaveBeenCalled();
    expect(detector.stats.stale).toBe(0);
  });

  test("after catching up, an outage that is still going pages at once", async () => {
    const nowMs = { value: T0 + 600_000 };
    const { detector, processAlert } = timedSetup({ nowMs });
    for (let i = 0; i < 3; i++) await detector.handleMessage(msg(log({ timestamp: at(T0 + i * 100) }))); // old: stale
    expect(processAlert).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) await detector.handleMessage(msg(log({ timestamp: at(T0 + 599_000 + i * 100) }))); // current
    expect(processAlert).toHaveBeenCalledTimes(1);
  });

  test("the alert's timestamp is the triggering error's event time, not processing time", async () => {
    const nowMs = { value: T0 + 120_000 };
    const { detector, processAlert } = timedSetup({ nowMs, threshold: 0 });
    await detector.handleMessage(msg(log({ timestamp: at(T0 + 1500) })));
    expect(processAlert.mock.calls[0][0].timestamp).toBe(at(T0 + 1500));
  });

  test("an error just inside the age limit still pages", async () => {
    const nowMs = { value: T0 + 300_000 };
    const { detector, processAlert } = timedSetup({ nowMs, threshold: 0 });
    await detector.handleMessage(msg(log({ timestamp: at(T0) })));
    expect(processAlert).toHaveBeenCalledTimes(1);
  });

  test("late errors are counted, and so are errors without a timestamp", async () => {
    const nowMs = { value: T0 + 200_000 };
    const { detector } = timedSetup({ nowMs, threshold: 9 });
    await detector.handleMessage(msg(log({ timestamp: at(T0 + 150_000) })));
    await detector.handleMessage(msg(log({ timestamp: at(T0) }))); // 150 s behind the mark: late
    await detector.handleMessage(msg(log())); // no timestamp
    expect(detector.stats.late).toBe(1);
    expect(detector.stats.noTimestamp).toBe(1);
  });

  test("stale applies in ml mode too: the model's yes on an old error is not paged", async () => {
    const nowMs = { value: T0 + 3_600_000 };
    const processAlert = jest.fn().mockResolvedValue();
    const mlClient = { predict: jest.fn().mockResolvedValue({ label: true, probability: 0.99 }), observe: jest.fn() };
    const windowCounter = createWindowCounter({ store: createMemoryWindowStore(), windowMs: 60000, threshold: 99, now: () => nowMs.value });
    const detector = createDetector({ windowCounter, processAlert, logger: silentLogger, mode: "ml", mlClient, maxAlertAgeMs: 300000, now: () => nowMs.value });
    await detector.handleMessage(msg(log({ timestamp: at(T0) })));
    expect(processAlert).not.toHaveBeenCalled();
    expect(detector.stats.stale).toBe(1);
  });
});

test("a CRITICAL in the window makes the alert CRITICAL", async () => {
  const { detector, processAlert } = setup({ threshold: 1 });
  await detector.handleMessage(msg(log({ level: "CRITICAL" })));
  await detector.handleMessage(msg(log()));
  expect(processAlert.mock.calls[0][0].severity).toBe("CRITICAL");
});

test.each(["INFO", "WARN", "DEBUG"])("%s logs never count", async (level) => {
  const { detector, processAlert } = setup({ threshold: 0 });
  await detector.handleMessage(msg(log({ level })));
  expect(processAlert).not.toHaveBeenCalled();
  expect(detector.stats.ignored).toBe(1);
});

describe("malformed messages are skipped, never thrown", () => {
  test.each([
    ["invalid JSON", "{not json"],
    ["empty value", null],
    ["a JSON array", "[1]"],
    ["JSON null", "null"],
    ["a number", "42"],
    ["missing service", { level: "ERROR", message: "m" }],
    ["missing level", { service: "s", message: "m" }],
    ["non-string level", { service: "s", level: 3, message: "m" }],
    ["error log without a message", { service: "s", level: "ERROR" }],
  ])("%s", async (_label, value) => {
    const { detector, processAlert } = setup({ threshold: 0 });
    await expect(detector.handleMessage(msg(value))).resolves.toBeUndefined();
    expect(detector.stats.malformed).toBe(1);
    expect(processAlert).not.toHaveBeenCalled();
  });

  test("a bad message in the middle doesn't disturb the count", async () => {
    const { detector, processAlert } = setup({ threshold: 2 });
    await detector.handleMessage(msg(log()));
    await detector.handleMessage(msg("{garbage"));
    await detector.handleMessage(msg(log()));
    await detector.handleMessage(msg(log()));
    expect(processAlert).toHaveBeenCalledTimes(1);
    expect(detector.stats).toMatchObject({ malformed: 1, processed: 3 });
  });
});

test("redelivering the same Kafka message does not double count", async () => {
  const { detector, processAlert } = setup({ threshold: 1 });
  const m = msg(log());
  await detector.handleMessage(m);
  await detector.handleMessage(m); // redelivery: same partition + offset
  expect(processAlert).not.toHaveBeenCalled();
});

test("a real failure (alert pipeline down) propagates so Kafka redelivers", async () => {
  const processAlert = jest.fn().mockRejectedValue(new Error("mongo down"));
  const { detector } = setup({ threshold: 0, processAlert });
  await expect(detector.handleMessage(msg(log()))).rejects.toThrow("mongo down");
});

test("a window-store failure propagates too", async () => {
  const windowCounter = { record: jest.fn().mockRejectedValue(new Error("redis down")) };
  const detector = createDetector({ windowCounter, processAlert: jest.fn(), logger: silentLogger });
  await expect(detector.handleMessage(msg(log()))).rejects.toThrow("redis down");
});

// ---- ML modes -------------------------------------------------------------------------------

describe("detector modes", () => {
  const prediction = (label, probability = label ? 0.95 : 0.01) => ({ label, probability, modelVersion: "v1", threshold: 0.09, topFeatures: [{ feature: "err_60", value: 9, normal: 1, contribution: 0.5 }] });

  function modeSetup({ mode, threshold = 2, predict, observe = jest.fn() } = {}) {
    const processAlert = jest.fn().mockResolvedValue();
    const recordDecision = jest.fn().mockResolvedValue();
    const mlClient = { predict: predict ?? jest.fn().mockResolvedValue(prediction(false)), observe };
    const windowCounter = createWindowCounter({ store: createMemoryWindowStore(), windowMs: 60000, threshold });
    const detector = createDetector({ windowCounter, processAlert, logger: silentLogger, mode, mlClient, recordDecision });
    return { detector, processAlert, recordDecision, mlClient };
  }
  const burst = async (d, n) => {
    for (let i = 0; i < n; i++) await d.handleMessage(msg(log()));
  };

  test("rule mode never touches the ML client", async () => {
    const { detector, mlClient, processAlert } = modeSetup({ mode: "rule" });
    await burst(detector, 3);
    expect(mlClient.predict).not.toHaveBeenCalled();
    expect(mlClient.observe).not.toHaveBeenCalled();
    expect(processAlert).toHaveBeenCalledTimes(1);
  });

  test("a non-rule mode without an ML client is a configuration error", () => {
    const windowCounter = createWindowCounter({ store: createMemoryWindowStore(), windowMs: 60000, threshold: 1 });
    expect(() => createDetector({ windowCounter, processAlert: jest.fn(), logger: silentLogger, mode: "ml" })).toThrow(/ML client/);
  });

  test("shadow: the rule decides, the model is only compared", async () => {
    const { detector, processAlert, recordDecision } = modeSetup({ mode: "shadow", predict: jest.fn().mockResolvedValue(prediction(true)) });
    await burst(detector, 3); // rule fires on the 3rd
    expect(processAlert).toHaveBeenCalledTimes(1); // only the rule's alert; the model said "flag" on all three
    expect(recordDecision.mock.calls.map((c) => c[0])).toEqual(["ml_only", "ml_only", "both_flag"]);
  });

  test("shadow: records all four outcomes and unavailability", async () => {
    const predict = jest
      .fn()
      .mockResolvedValueOnce(prediction(false)) // rule quiet, model quiet
      .mockResolvedValueOnce(prediction(false))
      .mockResolvedValueOnce(prediction(false)) // rule flags, model quiet -> rule_only
      .mockResolvedValueOnce(null); // model down
    const { detector, recordDecision } = modeSetup({ mode: "shadow", predict });
    await burst(detector, 4);
    expect(recordDecision.mock.calls.map((c) => c[0])).toEqual(["both_quiet", "both_quiet", "rule_only", "ml_unavailable"]);
  });

  test("shadow: a failing scoreboard never breaks detection", async () => {
    const { detector, processAlert, recordDecision } = modeSetup({ mode: "shadow" });
    recordDecision.mockRejectedValue(new Error("redis down"));
    await burst(detector, 3);
    expect(processAlert).toHaveBeenCalledTimes(1);
  });

  test("ml: the model decides, even below the rule threshold, and its explanation rides on the alert", async () => {
    const { detector, processAlert } = modeSetup({ mode: "ml", threshold: 100, predict: jest.fn().mockResolvedValue(prediction(true, 0.97)) });
    await burst(detector, 1);
    expect(processAlert).toHaveBeenCalledTimes(1);
    expect(processAlert.mock.calls[0][0].ml).toMatchObject({ mode: "ml", probability: 0.97, modelVersion: "v1", topFeatures: [{ feature: "err_60" }] });
  });

  test("ml: a quiet model vetoes the rule", async () => {
    const { detector, processAlert } = modeSetup({ mode: "ml", threshold: 1, predict: jest.fn().mockResolvedValue(prediction(false)) });
    await burst(detector, 5);
    expect(processAlert).not.toHaveBeenCalled();
  });

  test("ml: falls back to the rule when the model cannot answer", async () => {
    const { detector, processAlert } = modeSetup({ mode: "ml", threshold: 2, predict: jest.fn().mockResolvedValue(null) });
    await burst(detector, 3);
    expect(processAlert).toHaveBeenCalledTimes(1);
    expect(processAlert.mock.calls[0][0].ml).toBeUndefined();
    expect(detector.stats.mlFallbacks).toBe(3);
  });

  test("non-error logs are handed to the client as context, not counted", async () => {
    const { detector, mlClient } = modeSetup({ mode: "shadow" });
    await detector.handleMessage(msg(log({ level: "INFO", timestamp: "2026-01-01T00:00:00.000Z" })));
    expect(mlClient.observe).toHaveBeenCalledTimes(1);
    expect(detector.stats.ignored).toBe(1);
  });
});
