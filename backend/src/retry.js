const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Calls fn(attempt) until it succeeds, retrying with exponential backoff + jitter.
// Throws the last error once `retries` retries are used up.
async function retryWithBackoff(
  fn,
  { retries = 5, baseMs = 200, maxMs = 5000, sleep = defaultSleep, random = Math.random, onRetry } = {},
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries) throw err;
      const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
      const delay = Math.round(ceiling * (0.5 + random() / 2)); // 50-100% of the ceiling
      onRetry?.(err, attempt + 1, delay);
      await sleep(delay);
    }
  }
}

module.exports = { retryWithBackoff };
