const { createBatchProcessor, handleBatch, toDlqMessages, parseMessage, classifyBulkResult } = require("../src/indexerCore");
const { silentLogger } = require("./helpers/fakes");

const TOPIC = "logs.raw";
const goodLog = (over = {}) => ({
  service: "payment-service",
  level: "ERROR",
  message: "boom",
  timestamp: "2026-01-01T00:00:00.000Z",
  traceId: "t1",
  ...over,
});
const msg = (offset, value = goodLog(), key = "payment-service") => ({
  offset: String(offset),
  key: Buffer.from(key),
  value: value === null ? null : Buffer.from(typeof value === "string" ? value : JSON.stringify(value)),
});

const okResponse = (n) => ({ errors: false, items: Array.from({ length: n }, () => ({ index: { status: 201 } })) });
const itemError = (status, type = "mapper_parsing_exception") => ({ index: { status, error: { type, reason: "bad" } } });
const itemOk = () => ({ index: { status: 201 } });

function setup(overrides = {}) {
  const deps = {
    bulk: jest.fn().mockImplementation(async ({ operations }) => okResponse(operations.length / 2)),
    publishLog: jest.fn().mockResolvedValue(),
    sendToDlq: jest.fn().mockResolvedValue(),
    indexFor: (log) => `logs-${log.timestamp.slice(0, 10)}`,
    topic: TOPIC,
    retry: { retries: 3, baseMs: 1, sleep: async () => {} },
    logger: silentLogger,
    ...overrides,
  };
  return { deps, processor: createBatchProcessor(deps) };
}

describe("parseMessage", () => {
  const p = (m) => parseMessage(m, { topic: TOPIC, partition: 2 });

  test("builds a deterministic id from topic, partition and offset", () => {
    expect(p(msg(41)).entry.id).toBe("logs.raw-2-41");
  });

  test.each([
    ["invalid JSON", msg(1, "{not json")],
    ["null value (tombstone)", msg(1, null)],
    ["a JSON array", msg(1, "[1,2]")],
    ["JSON null", msg(1, "null")],
    ["missing service", msg(1, goodLog({ service: undefined }))],
    ["empty message", msg(1, goodLog({ message: "" }))],
    ["non-string level", msg(1, goodLog({ level: 5 }))],
    ["missing timestamp", msg(1, goodLog({ timestamp: undefined }))],
    ["unparseable timestamp", msg(1, goodLog({ timestamp: "yesterday-ish" }))],
  ])("dead-letters: %s", (_label, m) => {
    const r = p(m);
    expect(r.entry).toBeUndefined();
    expect(r.dead).toMatchObject({ stage: "parse", source: { topic: TOPIC, partition: 2, offset: "1" } });
    expect(r.dead.error).toEqual(expect.any(String));
  });

  test("keeps the raw payload so a DLQ entry can be replayed", () => {
    expect(p(msg(1, "{not json")).dead.raw).toBe("{not json");
  });
});

describe("classifyBulkResult", () => {
  const entries = ["a", "b", "c"].map((id) => ({ id }));

  test("no errors -> nothing to retry or reject", () => {
    expect(classifyBulkResult({ errors: false, items: [] }, entries)).toEqual({ retryable: [], rejected: [] });
  });

  test("429 and 5xx are retryable; other 4xx are rejected", () => {
    const r = classifyBulkResult({ errors: true, items: [itemError(429), itemOk(), itemError(400)] }, entries);
    expect(r.retryable.map((e) => e.id)).toEqual(["a"]);
    expect(r.rejected.map((x) => x.entry.id)).toEqual(["c"]);
    expect(r.rejected[0].error).toContain("mapper_parsing_exception");
  });

  test("503 is retryable", () => {
    const r = classifyBulkResult({ errors: true, items: [itemError(503), itemOk(), itemOk()] }, entries);
    expect(r.retryable).toHaveLength(1);
  });
});

describe("createBatchProcessor.processChunk", () => {
  test("indexes a chunk with one bulk call using deterministic ids", async () => {
    const { processor, deps } = setup();
    const r = await processor.processChunk([msg(10), msg(11), msg(12)], 1);

    expect(deps.bulk).toHaveBeenCalledTimes(1);
    const ops = deps.bulk.mock.calls[0][0].operations;
    expect(ops).toHaveLength(6);
    expect(ops[0]).toEqual({ index: { _index: "logs-2026-01-01", _id: "logs.raw-1-10" } });
    expect(ops[1]).toMatchObject({ service: "payment-service" });
    expect(ops[4]).toEqual({ index: { _index: "logs-2026-01-01", _id: "logs.raw-1-12" } });
    expect(r).toEqual({ indexed: 3, deadLettered: 0 });
  });

  test("redelivery produces identical ids, so replays overwrite instead of duplicating", async () => {
    const { processor, deps } = setup();
    await processor.processChunk([msg(10), msg(11)], 0);
    await processor.processChunk([msg(10), msg(11)], 0);
    const ids = (call) => call[0].operations.filter((_, i) => i % 2 === 0).map((o) => o.index._id);
    expect(ids(deps.bulk.mock.calls[0])).toEqual(ids(deps.bulk.mock.calls[1]));
  });

  test("publishes live events only after indexing succeeds", async () => {
    const { processor, deps } = setup();
    await processor.processChunk([msg(1), msg(2)], 0);
    expect(deps.publishLog).toHaveBeenCalledTimes(2);
  });

  test("an empty chunk does nothing", async () => {
    const { processor, deps } = setup();
    expect(await processor.processChunk([], 0)).toEqual({ indexed: 0, deadLettered: 0 });
    expect(deps.bulk).not.toHaveBeenCalled();
  });

  test("a poison message goes to the DLQ and its neighbours are still indexed", async () => {
    const { processor, deps } = setup();
    const r = await processor.processChunk([msg(1), msg(2, "{broken"), msg(3)], 0);

    expect(r).toEqual({ indexed: 2, deadLettered: 1 });
    expect(deps.bulk.mock.calls[0][0].operations).toHaveLength(4);
    const dead = deps.sendToDlq.mock.calls[0][0];
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({ stage: "parse", raw: "{broken", source: { offset: "2" } });
    expect(deps.publishLog).toHaveBeenCalledTimes(2);
  });

  test("a chunk of only poison messages never calls Elasticsearch", async () => {
    const { processor, deps } = setup();
    await processor.processChunk([msg(1, "x"), msg(2, null)], 0);
    expect(deps.bulk).not.toHaveBeenCalled();
    expect(deps.sendToDlq).toHaveBeenCalledTimes(1);
  });

  test("a document Elasticsearch permanently rejects (400) is dead-lettered, not retried", async () => {
    const bulk = jest.fn().mockResolvedValue({ errors: true, items: [itemOk(), itemError(400), itemOk()] });
    const { processor, deps } = setup({ bulk });
    const r = await processor.processChunk([msg(1), msg(2), msg(3)], 0);

    expect(bulk).toHaveBeenCalledTimes(1); // no retry
    expect(r).toEqual({ indexed: 2, deadLettered: 1 });
    expect(deps.sendToDlq.mock.calls[0][0][0]).toMatchObject({ stage: "index", source: { offset: "2" } });
    expect(deps.publishLog).toHaveBeenCalledTimes(2); // the rejected one is not announced
  });

  test("only the documents that got 429 are retried", async () => {
    const bulk = jest
      .fn()
      .mockResolvedValueOnce({ errors: true, items: [itemOk(), itemError(429, "es_rejected_execution_exception"), itemOk()] })
      .mockResolvedValueOnce(okResponse(1));
    const { processor } = setup({ bulk });
    const r = await processor.processChunk([msg(1), msg(2), msg(3)], 0);

    expect(bulk).toHaveBeenCalledTimes(2);
    expect(bulk.mock.calls[1][0].operations).toHaveLength(2); // one doc = action + source
    expect(bulk.mock.calls[1][0].operations[0].index._id).toBe("logs.raw-0-2");
    expect(r.indexed).toBe(3);
  });

  test("a transport failure (ES down) is retried with the whole chunk", async () => {
    const bulk = jest
      .fn()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockImplementation(async ({ operations }) => okResponse(operations.length / 2));
    const { processor } = setup({ bulk });
    const r = await processor.processChunk([msg(1), msg(2)], 0);

    expect(bulk).toHaveBeenCalledTimes(3);
    expect(bulk.mock.calls[2][0].operations).toHaveLength(4);
    expect(r.indexed).toBe(2);
  });

  test("when retries are exhausted it throws, so Kafka redelivers, and nothing is announced", async () => {
    const bulk = jest.fn().mockRejectedValue(new Error("ES down"));
    const { processor, deps } = setup({ bulk });

    await expect(processor.processChunk([msg(1)], 0)).rejects.toThrow("ES down");
    expect(bulk).toHaveBeenCalledTimes(4); // 1 + 3 retries
    expect(deps.publishLog).not.toHaveBeenCalled();
    expect(deps.sendToDlq).not.toHaveBeenCalled();
  });

  test("persistent 429s exhaust retries and throw", async () => {
    const bulk = jest.fn().mockResolvedValue({ errors: true, items: [itemError(429)] });
    const { processor } = setup({ bulk });
    await expect(processor.processChunk([msg(1)], 0)).rejects.toThrow(/retryable/);
  });

  test("if the DLQ itself is unavailable the chunk fails instead of silently dropping the message", async () => {
    const sendToDlq = jest.fn().mockRejectedValue(new Error("kafka down"));
    const { processor } = setup({ sendToDlq });
    await expect(processor.processChunk([msg(1, "{bad")], 0)).rejects.toThrow("kafka down");
  });
});

describe("handleBatch", () => {
  function batchOf(n, partition = 0) {
    return { partition, messages: Array.from({ length: n }, (_, i) => msg(100 + i)) };
  }
  const run = (batch, over = {}, bulkSize = 4) => {
    const processor = { processChunk: jest.fn().mockResolvedValue({}) };
    const ctx = {
      batch,
      resolveOffset: jest.fn(),
      heartbeat: jest.fn().mockResolvedValue(),
      isRunning: () => true,
      isStale: () => false,
      ...over,
    };
    return { processor, ctx, done: handleBatch(ctx, processor, bulkSize) };
  };

  test("splits a batch into bulk-sized chunks", async () => {
    const { processor, ctx, done } = run(batchOf(10));
    await done;
    expect(processor.processChunk.mock.calls.map((c) => c[0].length)).toEqual([4, 4, 2]);
    expect(processor.processChunk.mock.calls[0][1]).toBe(0); // partition passed through
    expect(ctx.heartbeat).toHaveBeenCalledTimes(3);
  });

  test("resolves the offset of the last message of each chunk, after it is processed", async () => {
    const { ctx, done } = run(batchOf(10));
    await done;
    expect(ctx.resolveOffset.mock.calls.map((c) => c[0])).toEqual(["103", "107", "109"]);
  });

  test("does not resolve offsets for a chunk that fails, but keeps earlier ones", async () => {
    const processor = { processChunk: jest.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("ES down")) };
    const resolveOffset = jest.fn();
    await expect(
      handleBatch({ batch: batchOf(10), resolveOffset, heartbeat: async () => {}, isRunning: () => true, isStale: () => false }, processor, 4),
    ).rejects.toThrow("ES down");
    expect(resolveOffset.mock.calls.map((c) => c[0])).toEqual(["103"]);
  });

  test("stops between chunks once shutdown has begun", async () => {
    let running = true;
    const processor = {
      processChunk: jest.fn().mockImplementation(async () => {
        running = false; // SIGTERM arrives while chunk 1 is in flight
      }),
    };
    const resolveOffset = jest.fn();
    await handleBatch({ batch: batchOf(10), resolveOffset, heartbeat: async () => {}, isRunning: () => running, isStale: () => false }, processor, 4);

    expect(processor.processChunk).toHaveBeenCalledTimes(1); // the in-flight chunk finished...
    expect(resolveOffset).toHaveBeenCalledWith("103"); // ...and was committed; the rest is replayed later
  });

  test("stops when the batch has gone stale (rebalance)", async () => {
    const { processor, done } = run(batchOf(10), { isStale: () => true });
    await done;
    expect(processor.processChunk).not.toHaveBeenCalled();
  });
});

describe("toDlqMessages", () => {
  test("wraps each dead entry with its error, source, raw payload and a timestamp", () => {
    const now = () => new Date("2026-02-02T00:00:00Z");
    const [m] = toDlqMessages([{ stage: "parse", error: "invalid JSON", source: { topic: TOPIC, partition: 0, offset: "7" }, raw: "{x", key: "svc" }], { now });
    expect(m.key).toBe("svc");
    expect(JSON.parse(m.value)).toEqual({
      stage: "parse",
      error: "invalid JSON",
      source: { topic: TOPIC, partition: 0, offset: "7" },
      raw: "{x",
      failedAt: "2026-02-02T00:00:00.000Z",
    });
  });
});
