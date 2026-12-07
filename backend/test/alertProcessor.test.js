const { createAlertProcessor } = require("../src/alertProcessor");
const { buildFingerprint } = require("../src/fingerprint");
const { createFakeCollection, createFakeRedis, silentLogger } = require("./helpers/fakes");

const alert = (over = {}) => ({
  service: "payment-service",
  errorType: "DB connection timeout after 30s",
  severity: "WARNING",
  message: "DB connection timeout after 30s",
  timestamp: "2026-01-01T00:00:00.000Z",
  count: 6,
  traceIds: ["t1", "t2"],
  traces: [
    { traceId: "t1", timestamp: "2026-01-01T00:00:00.000Z" },
    { traceId: "t2", timestamp: "2026-01-01T00:00:00.100Z" },
  ],
  ...over,
});

function setup(overrides = {}) {
  const redis = overrides.redis || createFakeRedis();
  const collection = overrides.collection || createFakeCollection();
  const notify = overrides.notify || jest.fn().mockResolvedValue();
  const { processAlert } = createAlertProcessor({
    redis,
    getCollection: () => collection,
    notify,
    logger: silentLogger,
    dedupTtlSeconds: 300,
  });
  return { processAlert, redis, collection, notify };
}

describe("processAlert", () => {
  test("first alert creates an incident and notifies", async () => {
    const { processAlert, collection, notify } = setup();
    const r = await processAlert(alert());

    expect(r.action).toBe("created");
    expect(collection.docs).toHaveLength(1);
    expect(collection.docs[0]).toMatchObject({ status: "open", service: "payment-service", count: 6 });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test("the incident keeps when each trace failed, and is marked as waiting for root-cause linking", async () => {
    const { processAlert, collection } = setup();
    await processAlert(alert());
    const doc = collection.docs[0];

    expect(doc.traces).toEqual(alert().traces);
    expect(doc.linkedAt).toBeNull(); // explicit null: the link sweeper picks it up
  });

  test("notification receives the saved incident (with _id)", async () => {
    const { processAlert, notify } = setup();
    await processAlert(alert());
    expect(notify.mock.calls[0][0]._id).toBeDefined();
  });

  test("RACE: concurrent identical alerts create exactly one incident and one notification", async () => {
    const { processAlert, collection, notify } = setup();
    const results = await Promise.all(Array.from({ length: 10 }, () => processAlert(alert())));

    expect(results.filter((r) => r.action === "created")).toHaveLength(1);
    expect(results.filter((r) => r.action === "suppressed")).toHaveLength(9);
    expect(collection.docs).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test("a duplicate is suppressed, counted in Redis and recorded on the open incident", async () => {
    const { processAlert, collection, redis, notify } = setup();
    await processAlert(alert());
    const r = await processAlert(alert({ timestamp: "2026-01-01T00:00:05.000Z" }));

    expect(r.action).toBe("suppressed");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await redis.get(`suppressed:${buildFingerprint(alert())}`)).toBe("1");
    expect(collection.docs).toHaveLength(1);
    expect(collection.docs[0].count).toBe(7);
    expect(collection.docs[0].lastSeenAt).toEqual(new Date("2026-01-01T00:00:05.000Z"));
  });

  test("messages that differ only by numbers dedup to one incident", async () => {
    const { processAlert, collection } = setup();
    await processAlert(alert({ errorType: "timeout after 3021ms" }));
    const r = await processAlert(alert({ errorType: "timeout after 2987ms" }));
    expect(r.action).toBe("suppressed");
    expect(collection.docs).toHaveLength(1);
  });

  test("escalation WARNING -> CRITICAL updates the same incident instead of opening a second", async () => {
    const { processAlert, collection } = setup();
    await processAlert(alert());
    await processAlert(alert({ severity: "CRITICAL" }));

    expect(collection.docs).toHaveLength(1);
    expect(collection.docs[0].severity).toBe("CRITICAL");
  });

  test("different services are separate incidents", async () => {
    const { processAlert, collection } = setup();
    await processAlert(alert());
    await processAlert(alert({ service: "auth-service" }));
    expect(collection.docs).toHaveLength(2);
  });

  test("expired dedup key + still-open incident = recurrence, not a duplicate incident", async () => {
    const { processAlert, collection, redis, notify } = setup();
    await processAlert(alert());
    redis.store.delete(`alert:${buildFingerprint(alert())}`); // TTL elapsed

    const r = await processAlert(alert({ timestamp: "2026-01-01T00:10:00.000Z" }));
    expect(r.action).toBe("updated");
    expect(collection.docs).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test("after an incident is resolved and the key expires, a new incident opens", async () => {
    const { processAlert, collection, redis } = setup();
    await processAlert(alert());
    collection.docs[0].status = "resolved";
    redis.store.delete(`alert:${buildFingerprint(alert())}`);

    const r = await processAlert(alert());
    expect(r.action).toBe("created");
    expect(collection.docs).toHaveLength(2);
  });

  test("if saving the incident fails, the dedup claim is released so a retry can succeed", async () => {
    const collection = createFakeCollection();
    const realInsert = collection.insertOne;
    collection.insertOne = jest.fn().mockRejectedValueOnce(new Error("mongo down"));
    const { processAlert, redis, notify } = setup({ collection });

    await expect(processAlert(alert())).rejects.toThrow("mongo down");
    expect(notify).not.toHaveBeenCalled(); // never page for an incident that doesn't exist
    expect(redis.store.has(`alert:${buildFingerprint(alert())}`)).toBe(false);

    collection.insertOne = realInsert;
    const retry = await processAlert(alert());
    expect(retry.action).toBe("created");
  });

  test("a failing notification does not undo or fail the incident", async () => {
    const notify = jest.fn().mockRejectedValue(new Error("slack down"));
    const { processAlert, collection } = setup({ notify });

    const r = await processAlert(alert());
    expect(r.action).toBe("created");
    expect(collection.docs).toHaveLength(1);
  });

  test("the dedup key is claimed with NX and the configured TTL", async () => {
    const redis = createFakeRedis();
    const spy = jest.spyOn(redis, "set");
    const { processAlert } = setup({ redis });
    await processAlert(alert());
    expect(spy.mock.calls[0].slice(2)).toEqual(["EX", 300, "NX"]);
  });
});

describe("ML explanation on incidents", () => {
  test("is stored when the alert carries one, absent otherwise", async () => {
    const ml = { probability: 0.93, label: true, modelVersion: "v1", mode: "ml", topFeatures: [{ feature: "err_60", value: 9, normal: 1, contribution: 0.5 }] };
    const { processAlert, collection } = setup();
    await processAlert(alert({ ml }));
    await processAlert(alert({ service: "other-service" }));
    expect(collection.docs[0].ml).toEqual(ml);
    expect("ml" in collection.docs[1]).toBe(false);
  });
});
