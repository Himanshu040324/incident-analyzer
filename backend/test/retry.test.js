const { retryWithBackoff } = require("../src/retry");

const noJitter = () => 1; // delay = full ceiling

test("returns the result without retrying when fn succeeds", async () => {
  const fn = jest.fn().mockResolvedValue("ok");
  const sleep = jest.fn();
  await expect(retryWithBackoff(fn, { sleep })).resolves.toBe("ok");
  expect(fn).toHaveBeenCalledTimes(1);
  expect(sleep).not.toHaveBeenCalled();
});

test("retries until fn succeeds", async () => {
  const fn = jest.fn().mockRejectedValueOnce(new Error("a")).mockRejectedValueOnce(new Error("b")).mockResolvedValue("ok");
  const sleep = jest.fn();
  await expect(retryWithBackoff(fn, { retries: 5, sleep, random: noJitter })).resolves.toBe("ok");
  expect(fn).toHaveBeenCalledTimes(3);
});

test("backs off exponentially and caps at maxMs", async () => {
  const fn = jest.fn().mockRejectedValue(new Error("down"));
  const sleep = jest.fn();
  await expect(retryWithBackoff(fn, { retries: 5, baseMs: 100, maxMs: 700, sleep, random: noJitter })).rejects.toThrow("down");
  expect(sleep.mock.calls.map((c) => c[0])).toEqual([100, 200, 400, 700, 700]);
});

test("applies jitter between 50% and 100% of the ceiling", async () => {
  const sleep = jest.fn();
  const fn = jest.fn().mockRejectedValue(new Error("x"));
  await retryWithBackoff(fn, { retries: 1, baseMs: 1000, sleep, random: () => 0 }).catch(() => {});
  expect(sleep).toHaveBeenCalledWith(500);
});

test("throws the last error after exhausting retries, with retries+1 attempts", async () => {
  const fn = jest.fn().mockRejectedValue(new Error("still down"));
  await expect(retryWithBackoff(fn, { retries: 3, sleep: jest.fn() })).rejects.toThrow("still down");
  expect(fn).toHaveBeenCalledTimes(4);
});

test("retries: 0 means a single attempt", async () => {
  const fn = jest.fn().mockRejectedValue(new Error("nope"));
  await expect(retryWithBackoff(fn, { retries: 0, sleep: jest.fn() })).rejects.toThrow("nope");
  expect(fn).toHaveBeenCalledTimes(1);
});

test("reports each retry through onRetry", async () => {
  const onRetry = jest.fn();
  const fn = jest.fn().mockRejectedValueOnce(new Error("a")).mockResolvedValue("ok");
  await retryWithBackoff(fn, { sleep: jest.fn(), random: noJitter, baseMs: 10, onRetry });
  expect(onRetry).toHaveBeenCalledWith(expect.any(Error), 1, 10);
});
