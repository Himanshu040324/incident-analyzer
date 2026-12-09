const { createIdleCloser, idleFilter, CLOSE_UPDATE } = require("../src/idleCloser");

const silent = () => ({ info: jest.fn(), error: jest.fn(), warn() {}, debug() {} });

describe("idleFilter", () => {
  const cutoff = new Date("2026-01-01T00:00:00Z");

  test("targets only active incidents, by lastSeenAt with a firstSeenAt fallback", () => {
    expect(idleFilter(cutoff)).toEqual({
      status: { $in: ["open", "acknowledged"] },
      $or: [{ lastSeenAt: { $lt: cutoff } }, { lastSeenAt: { $exists: false }, firstSeenAt: { $lt: cutoff } }],
    });
  });

  test("never matches already resolved incidents", () => {
    expect(idleFilter(cutoff).status.$in).not.toContain("resolved");
  });
});

describe("CLOSE_UPDATE", () => {
  test("resolves as of the last activity, marked automatic", () => {
    const set = CLOSE_UPDATE[0].$set;
    expect(set.status).toBe("resolved");
    expect(set.resolvedBy).toBe("auto");
    expect(set.resolvedAt).toEqual({ $ifNull: ["$lastSeenAt", "$firstSeenAt"] }); // MTTR = how long it lasted
  });
});

describe("createIdleCloser", () => {
  test("closes everything idle for longer than idleMs, measured from now", async () => {
    const close = jest.fn().mockResolvedValue(3);
    const logger = silent();
    const closer = createIdleCloser({ close, idleMs: 900000, intervalMs: 1000, now: () => 10_000_000, logger });

    expect(await closer.closeOnce()).toBe(3);
    expect(close).toHaveBeenCalledWith(new Date(10_000_000 - 900000));
    expect(logger.info).toHaveBeenCalledWith({ closed: 3 }, expect.any(String));
  });

  test("is quiet when nothing was idle", async () => {
    const logger = silent();
    const closer = createIdleCloser({ close: async () => 0, idleMs: 1, intervalMs: 1000, logger });
    await closer.closeOnce();
    expect(logger.info).not.toHaveBeenCalled();
  });

  describe("scheduling", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test("runs every interval, never overlaps, survives a failure, and stop() waits", async () => {
      let release;
      const close = jest
        .fn()
        .mockRejectedValueOnce(new Error("mongo down"))
        .mockImplementationOnce(() => new Promise((r) => (release = () => r(1))))
        .mockResolvedValue(0);
      const logger = silent();
      const closer = createIdleCloser({ close, idleMs: 1, intervalMs: 1000, logger });

      closer.start();
      await jest.advanceTimersByTimeAsync(1000); // fails
      expect(logger.error).toHaveBeenCalledWith({ err: "mongo down" }, expect.any(String));

      await jest.advanceTimersByTimeAsync(1000); // starts the slow run
      await jest.advanceTimersByTimeAsync(3000); // ticks while it is still running
      expect(close).toHaveBeenCalledTimes(2); // no overlapping runs

      const stopped = closer.stop();
      release();
      await stopped;
      await jest.advanceTimersByTimeAsync(5000);
      expect(close).toHaveBeenCalledTimes(2); // nothing runs after stop
    });
  });
});
