const { createMlClient } = require("../src/mlClient");
const { silentLogger } = require("./helpers/fakes");

const ok = (predictions) => ({ ok: true, status: 200, json: async () => ({ modelVersion: "v1", predictions }) });
const pred = { probability: 0.9, label: true, modelVersion: "v1", threshold: 0.09, topFeatures: [] };
const log = (over = {}) => ({ service: "a", level: "ERROR", message: "boom", traceId: "t", timestamp: "2026-01-01T00:00:00.000Z", ...over });

function make(fetchImpl, over = {}) {
  let t = 1000;
  const client = createMlClient({ url: "http://ml", timeoutMs: 50, featureSchemaVersion: 1, fetchImpl, now: () => t, logger: silentLogger, failureThreshold: 2, cooldownMs: 5000, ...over });
  return { client, advance: (ms) => (t += ms) };
}

test("returns the prediction for the last log in the request", async () => {
  const fetchImpl = jest.fn().mockResolvedValue(ok([null, pred]));
  const { client } = make(fetchImpl);
  client.observe(log({ level: "INFO" }));
  expect(await client.predict(log())).toEqual(pred);
  const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
  expect(body.featureSchemaVersion).toBe(1);
  expect(body.logs.map((l) => l.level)).toEqual(["INFO", "ERROR"]); // buffered log went first, in order
});

test("buffered logs are sent once, not again on the next call", async () => {
  const fetchImpl = jest.fn().mockResolvedValue(ok([pred]));
  const { client } = make(fetchImpl);
  client.observe(log({ level: "INFO" }));
  fetchImpl.mockResolvedValueOnce(ok([null, pred]));
  await client.predict(log());
  await client.predict(log());
  expect(JSON.parse(fetchImpl.mock.calls[1][1].body).logs).toHaveLength(1);
});

test("a timeout returns null instead of throwing", async () => {
  const fetchImpl = jest.fn((_u, { signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(signal.reason))));
  const { client } = make(fetchImpl, { timeoutMs: 20 });
  expect(await client.predict(log())).toBeNull();
  expect(client.stats.failed).toBe(1);
});

test("network error and HTTP 500 return null", async () => {
  const { client } = make(jest.fn().mockRejectedValueOnce(new Error("ECONNREFUSED")).mockResolvedValueOnce({ ok: false, status: 500 }), { failureThreshold: 10 });
  expect(await client.predict(log())).toBeNull();
  expect(await client.predict(log())).toBeNull();
});

test("a malformed reply returns null", async () => {
  const { client } = make(jest.fn().mockResolvedValue(ok([{ probability: "high" }])));
  expect(await client.predict(log())).toBeNull();
});

test("schema mismatch (409) is rejected and counted", async () => {
  const { client } = make(jest.fn().mockResolvedValue({ ok: false, status: 409 }));
  expect(await client.predict(log())).toBeNull();
  expect(client.stats.schemaMismatch).toBe(1);
});

test("circuit breaker: after repeated failures the service is not called until the cooldown ends", async () => {
  const fetchImpl = jest.fn().mockRejectedValue(new Error("down"));
  const { client, advance } = make(fetchImpl);
  await client.predict(log());
  await client.predict(log()); // second failure opens the breaker
  expect(fetchImpl).toHaveBeenCalledTimes(2);

  await client.predict(log());
  await client.predict(log());
  expect(fetchImpl).toHaveBeenCalledTimes(2); // skipped
  expect(client.stats.skippedBreakerOpen).toBe(2);

  advance(5001);
  fetchImpl.mockResolvedValue(ok([pred]));
  expect(await client.predict(log())).toEqual(pred); // probes again and recovers
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

test("a success resets the failure count", async () => {
  const fetchImpl = jest.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(ok([pred])).mockRejectedValueOnce(new Error("x")).mockResolvedValue(ok([pred]));
  const { client } = make(fetchImpl);
  await client.predict(log());
  await client.predict(log());
  await client.predict(log()); // failure 1 again, not 2
  expect(await client.predict(log())).toEqual(pred);
});

test("the pending buffer is capped (oldest dropped)", async () => {
  const fetchImpl = jest.fn().mockResolvedValue(ok(new Array(4).fill(null).concat([pred])));
  const { client } = make(fetchImpl, { maxPending: 3 });
  for (let i = 0; i < 10; i++) client.observe(log({ level: "INFO", message: `m${i}` }));
  await client.predict(log());
  const sent = JSON.parse(fetchImpl.mock.calls[0][1].body).logs;
  expect(sent.map((l) => l.message)).toEqual(["m7", "m8", "m9", "boom"]);
});

test("a log with no timestamp gets one rather than being rejected by the service", async () => {
  const fetchImpl = jest.fn().mockResolvedValue(ok([pred]));
  const { client } = make(fetchImpl);
  await client.predict(log({ timestamp: undefined }));
  expect(JSON.parse(fetchImpl.mock.calls[0][1].body).logs[0].timestamp).toMatch(/^\d{4}-/);
});

describe("warmUp", () => {
  const health = (body) => ({ ok: true, status: 200, json: async () => body });

  test("calls /healthz only (no logs sent), reports the served model and does not count as a prediction", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(health({ modelVersion: "v1", featureSchemaVersion: 1, warmupMs: 120 }));
    const { client } = make(fetchImpl);
    client.observe(log({ level: "INFO" }));
    const r = await client.warmUp();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe("http://ml/healthz");
    expect(fetchImpl.mock.calls[0][1].body).toBeUndefined();
    expect(r).toMatchObject({ ok: true, modelVersion: "v1", featureSchemaVersion: 1, serviceWarmupMs: 120 });
    expect(client.stats.calls).toBe(0);
    // the buffered context log is still sent with the first real prediction
    fetchImpl.mockResolvedValueOnce(ok([null, pred]));
    await client.predict(log());
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).logs).toHaveLength(2);
  });

  test("a schema mismatch is reported at startup", async () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const { client } = make(jest.fn().mockResolvedValue(health({ modelVersion: "v2", featureSchemaVersion: 2 })), { logger });
    await client.warmUp();
    expect(logger.error).toHaveBeenCalled();
  });

  test("an unreachable service never throws and does not open the breaker", async () => {
    const { client } = make(jest.fn().mockRejectedValueOnce(new Error("ECONNREFUSED")).mockResolvedValueOnce(ok([pred])));
    await expect(client.warmUp()).resolves.toMatchObject({ ok: false, error: "ECONNREFUSED" });
    expect(await client.predict(log())).toEqual(pred);
  });
});

describe("latency measurements (plan item 33)", () => {
  const withHeader = (ms) => ({ ...ok([pred]), headers: { get: (h) => (h === "x-process-ms" ? String(ms) : null) } });

  test("summarises call time and the service's own scoring time", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(withHeader(12.5));
    const { client } = make(fetchImpl, { timeoutMs: 1000 });
    for (let i = 0; i < 5; i++) await client.predict(log());
    const s = client.latencySummary();
    expect(s.calls).toBe(5);
    expect(s.serverMax).toBe(13);
    expect(s.totalP50).toBeGreaterThanOrEqual(0);
  });

  test("responses without the timing header still count, server time stays empty", async () => {
    const { client } = make(jest.fn().mockResolvedValue(ok([pred])));
    await client.predict(log());
    expect(client.latencySummary()).toMatchObject({ calls: 1, serverP99: null });
  });

  test("timeouts are counted separately from other failures", async () => {
    const hang = (_u, { signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(signal.reason)));
    const { client } = make(jest.fn(hang).mockRejectedValueOnce(new Error("ECONNREFUSED")), { timeoutMs: 20, failureThreshold: 10 });
    await client.predict(log());
    await client.predict(log());
    expect(client.stats).toMatchObject({ failed: 2, timeouts: 1 });
  });
});
