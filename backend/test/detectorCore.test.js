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
