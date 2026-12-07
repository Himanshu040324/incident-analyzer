const { createLinkSweeper } = require("../src/linkSweeper");
const { silentLogger } = require("./helpers/fakes");

const incident = (id) => ({ _id: id });

function setup(over = {}) {
  const deps = {
    findDue: jest.fn().mockResolvedValue([incident("a"), incident("b")]),
    link: jest.fn().mockResolvedValue(),
    markLinked: jest.fn().mockResolvedValue(),
    intervalMs: 1000,
    logger: silentLogger,
    ...over,
  };
  return { deps, sweeper: createLinkSweeper(deps) };
}

test("links each due incident and then marks it linked", async () => {
  const { sweeper, deps } = setup();
  expect(await sweeper.sweepOnce()).toBe(2);
  expect(deps.link.mock.calls.map((c) => c[0]._id)).toEqual(["a", "b"]);
  expect(deps.markLinked.mock.calls.map((c) => c[0])).toEqual(["a", "b"]);
});

test("an incident is marked linked only AFTER it was linked", async () => {
  const order = [];
  const { sweeper } = setup({
    link: jest.fn(async (i) => order.push(`link:${i._id}`)),
    markLinked: jest.fn(async (id) => order.push(`mark:${id}`)),
  });
  await sweeper.sweepOnce();
  expect(order).toEqual(["link:a", "mark:a", "link:b", "mark:b"]);
});

test("a failed link is NOT marked, so it is retried; the others still go through", async () => {
  const link = jest.fn().mockRejectedValueOnce(new Error("es down")).mockResolvedValue();
  const { sweeper, deps } = setup({ link });
  await sweeper.sweepOnce();
  expect(deps.markLinked.mock.calls.map((c) => c[0])).toEqual(["b"]);
});

test("nothing due: nothing happens", async () => {
  const { sweeper, deps } = setup({ findDue: jest.fn().mockResolvedValue([]) });
  expect(await sweeper.sweepOnce()).toBe(0);
  expect(deps.link).not.toHaveBeenCalled();
});

describe("timer", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("sweeps on every interval", async () => {
    const { sweeper, deps } = setup({ findDue: jest.fn().mockResolvedValue([]) });
    sweeper.start();
    await jest.advanceTimersByTimeAsync(3500);
    expect(deps.findDue).toHaveBeenCalledTimes(3);
    await sweeper.stop();
  });

  test("never overlaps sweeps: a slow sweep makes later ticks skip", async () => {
    let release;
    const findDue = jest.fn(() => new Promise((r) => (release = () => r([]))));
    const { sweeper } = setup({ findDue });
    sweeper.start();
    await jest.advanceTimersByTimeAsync(3500); // 3 ticks while the first sweep is still running
    expect(findDue).toHaveBeenCalledTimes(1);
    release();
    await sweeper.stop();
  });

  test("stop waits for the sweep in flight and stops the timer", async () => {
    let release;
    const findDue = jest.fn(() => new Promise((r) => (release = () => r([]))));
    const { sweeper } = setup({ findDue });
    sweeper.start();
    await jest.advanceTimersByTimeAsync(1100);

    let stopped = false;
    const stopping = sweeper.stop().then(() => (stopped = true));
    await Promise.resolve();
    expect(stopped).toBe(false); // still waiting
    release();
    await stopping;
    expect(stopped).toBe(true);

    await jest.advanceTimersByTimeAsync(5000);
    expect(findDue).toHaveBeenCalledTimes(1); // no further sweeps
  });

  test("an unexpected error in findDue does not kill the timer", async () => {
    const findDue = jest.fn().mockRejectedValueOnce(new Error("mongo blip")).mockResolvedValue([]);
    const { sweeper } = setup({ findDue });
    sweeper.start();
    await jest.advanceTimersByTimeAsync(2500);
    expect(findDue).toHaveBeenCalledTimes(2);
    await sweeper.stop();
  });
});
