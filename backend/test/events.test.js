const RedisMock = require("ioredis-mock");
const { EventEmitter } = require("events");
const { CHANNEL, createEventPublisher, createEventRelay } = require("../src/events");
const { silentLogger } = require("./helpers/fakes");

// A subscriber stand-in we can push raw messages into.
function fakeSubscriber() {
  const bus = new EventEmitter();
  return {
    on: (e, fn) => bus.on(e, fn),
    off: (e, fn) => bus.off(e, fn),
    subscribe: jest.fn().mockResolvedValue(),
    unsubscribe: jest.fn().mockResolvedValue(),
    deliver: (channel, raw) => bus.emit("message", channel, raw),
    deliverEvent: (type, payload) => bus.emit("message", CHANNEL, JSON.stringify({ type, payload })),
  };
}

describe("createEventPublisher", () => {
  test("publishes a typed JSON envelope on the shared channel", async () => {
    const redis = { publish: jest.fn().mockResolvedValue(1) };
    await createEventPublisher({ redis, logger: silentLogger })("new-log", { a: 1 });
    expect(redis.publish).toHaveBeenCalledWith(CHANNEL, JSON.stringify({ type: "new-log", payload: { a: 1 } }));
  });

  test("never throws when Redis is down", async () => {
    const redis = { publish: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")) };
    await expect(createEventPublisher({ redis, logger: silentLogger })("new-log", {})).resolves.toBeUndefined();
  });
});

describe("createEventRelay", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function setup(opts = {}) {
    const subscriber = fakeSubscriber();
    const emit = jest.fn();
    const relay = createEventRelay({ subscriber, emit, logger: silentLogger, flushMs: 250, ...opts });
    return { subscriber, emit, relay };
  }

  test("subscribes to the shared channel on start", async () => {
    const { relay, subscriber } = setup();
    await relay.start();
    expect(subscriber.subscribe).toHaveBeenCalledWith(CHANNEL);
    await relay.stop();
  });

  test("batches logs: nothing is emitted until the flush interval", async () => {
    const { relay, subscriber, emit } = setup();
    await relay.start();

    subscriber.deliverEvent("new-log", { n: 1 });
    subscriber.deliverEvent("new-log", { n: 2 });
    expect(emit).not.toHaveBeenCalled();

    jest.advanceTimersByTime(250);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("new-logs", [{ n: 1 }, { n: 2 }]);
    await relay.stop();
  });

  test("emits at most one batch per interval, however many logs arrive", async () => {
    const { relay, subscriber, emit } = setup();
    await relay.start();

    for (let i = 0; i < 1000; i++) subscriber.deliverEvent("new-log", { i });
    jest.advanceTimersByTime(250);
    expect(emit).toHaveBeenCalledTimes(1);
    await relay.stop();
  });

  test("emits nothing when no logs arrived (no empty batches)", async () => {
    const { relay, emit } = setup();
    await relay.start();
    jest.advanceTimersByTime(1000);
    expect(emit).not.toHaveBeenCalled();
    await relay.stop();
  });

  test("starts a fresh batch after each flush", async () => {
    const { relay, subscriber, emit } = setup();
    await relay.start();

    subscriber.deliverEvent("new-log", { n: 1 });
    jest.advanceTimersByTime(250);
    subscriber.deliverEvent("new-log", { n: 2 });
    jest.advanceTimersByTime(250);

    expect(emit).toHaveBeenNthCalledWith(1, "new-logs", [{ n: 1 }]);
    expect(emit).toHaveBeenNthCalledWith(2, "new-logs", [{ n: 2 }]);
    await relay.stop();
  });

  test("caps a batch at maxBatch, keeping the newest logs", async () => {
    const { relay, subscriber, emit } = setup({ maxBatch: 3 });
    await relay.start();

    for (let i = 1; i <= 5; i++) subscriber.deliverEvent("new-log", { i });
    jest.advanceTimersByTime(250);

    expect(emit).toHaveBeenCalledWith("new-logs", [{ i: 3 }, { i: 4 }, { i: 5 }]);
    await relay.stop();
  });

  test("incidents are emitted immediately, not batched", async () => {
    const { relay, subscriber, emit } = setup();
    await relay.start();

    subscriber.deliverEvent("new-incident", { _id: "x" });
    expect(emit).toHaveBeenCalledWith("new-incident", { _id: "x" });
    await relay.stop();
  });

  test.each([
    ["not json", "{{{"],
    ["json without a type", JSON.stringify({ payload: 1 })],
    ["json null", "null"],
  ])("ignores a malformed message (%s)", async (_label, raw) => {
    const { relay, subscriber, emit } = setup();
    await relay.start();
    expect(() => subscriber.deliver(CHANNEL, raw)).not.toThrow();
    jest.advanceTimersByTime(250);
    expect(emit).not.toHaveBeenCalled();
    await relay.stop();
  });

  test("ignores unknown event types and other channels", async () => {
    const { relay, subscriber, emit } = setup();
    await relay.start();
    subscriber.deliverEvent("mystery", {});
    subscriber.deliver("some-other-channel", JSON.stringify({ type: "new-incident", payload: {} }));
    jest.advanceTimersByTime(250);
    expect(emit).not.toHaveBeenCalled();
    await relay.stop();
  });

  test("stop flushes pending logs and stops the timer", async () => {
    const { relay, subscriber, emit } = setup();
    await relay.start();
    subscriber.deliverEvent("new-log", { n: 1 });

    await relay.stop();
    expect(emit).toHaveBeenCalledWith("new-logs", [{ n: 1 }]);
    expect(subscriber.unsubscribe).toHaveBeenCalledWith(CHANNEL);

    emit.mockClear();
    subscriber.deliverEvent("new-log", { n: 2 }); // listener removed
    jest.advanceTimersByTime(1000);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("publisher -> Redis pub/sub -> relay (ioredis API round trip)", () => {
  test("a worker's events reach the API's emit function", async () => {
    const workerRedis = new RedisMock();
    const apiSubscriber = workerRedis.duplicate();
    const emit = jest.fn();

    const relay = createEventRelay({ subscriber: apiSubscriber, emit, logger: silentLogger, flushMs: 20 });
    await relay.start();

    const publish = createEventPublisher({ redis: workerRedis, logger: silentLogger });
    await publish("new-incident", { _id: "abc", service: "svc" });
    await publish("new-log", { message: "hello" });

    await new Promise((r) => setTimeout(r, 80));
    await relay.stop();

    expect(emit).toHaveBeenCalledWith("new-incident", { _id: "abc", service: "svc" });
    expect(emit).toHaveBeenCalledWith("new-logs", [{ message: "hello" }]);
  });
});
