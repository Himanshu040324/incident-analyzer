// Kafka -> Elasticsearch indexing logic with all I/O injected (wired in indexer.js).
//
// Guarantees:
//  - at-least-once: offsets are resolved only after a chunk is fully handled, and
//    any failure that survives retries throws, so Kafka redelivers from the last
//    resolved offset
//  - idempotent: the ES _id is `topic-partition-offset`, so a redelivered message
//    overwrites its earlier copy instead of duplicating it
//  - poison messages never block the partition: unparseable/invalid logs and logs
//    Elasticsearch permanently rejects go to the dead-letter topic
const { retryWithBackoff } = require("./retry");

// ---- parsing ----------------------------------------------------------------

function validateLog(log) {
  if (log === null || typeof log !== "object" || Array.isArray(log)) return "log is not a JSON object";
  for (const field of ["service", "level", "message"]) {
    if (typeof log[field] !== "string" || log[field] === "") return `missing or invalid "${field}"`;
  }
  if (typeof log.timestamp !== "string" || Number.isNaN(Date.parse(log.timestamp))) {
    return 'missing or invalid "timestamp"';
  }
  return null;
}

// Returns { entry } for a good message or { dead } for one that belongs in the DLQ.
function parseMessage(message, { topic, partition }) {
  const source = { topic, partition, offset: String(message.offset) };
  const raw = message.value == null ? null : message.value.toString();

  const dead = (error) => ({ dead: { stage: "parse", error, source, raw, key: message.key?.toString() ?? null } });

  if (raw === null) return dead("empty message value");

  let log;
  try {
    log = JSON.parse(raw);
  } catch (err) {
    return dead(`invalid JSON: ${err.message}`);
  }

  const problem = validateLog(log);
  if (problem) return dead(`invalid log: ${problem}`);

  return { entry: { id: `${topic}-${partition}-${message.offset}`, log, source, raw } };
}

// ---- bulk response handling --------------------------------------------------

// Splits a bulk response into retryable and permanently rejected entries.
// 429 and 5xx are worth retrying; other 4xx (mapping errors etc.) never will succeed.
function classifyBulkResult(response, entries) {
  if (!response.errors) return { retryable: [], rejected: [] };

  const retryable = [];
  const rejected = [];
  response.items.forEach((item, i) => {
    const result = item.index || item.create || item.update || {};
    if (!result.error) return;
    const status = result.status;
    if (status === 429 || status >= 500) {
      retryable.push(entries[i]);
    } else {
      rejected.push({ entry: entries[i], error: `${result.error.type}: ${result.error.reason}` });
    }
  });
  return { retryable, rejected };
}

class RetryableBulkError extends Error {
  constructor(count) {
    super(`${count} document(s) rejected with a retryable status`);
    this.name = "RetryableBulkError";
  }
}

// ---- processor ----------------------------------------------------------------

// indexFor(log) -> name of the index this log belongs in (deterministic, so replays overwrite).
function createBatchProcessor({ bulk, publishLog, sendToDlq, indexFor, topic, retry = {}, logger }) {
  const retryOptions = {
    ...retry,
    onRetry: (err, attempt, delay) =>
      logger.warn({ err: err.message, attempt, delayMs: delay }, "indexing failed, retrying"),
  };

  async function indexWithRetry(entries) {
    let pending = entries;
    const rejected = [];

    await retryWithBackoff(async () => {
      const operations = pending.flatMap((e) => [{ index: { _index: indexFor(e.log), _id: e.id } }, e.log]);
      const response = await bulk({ operations });

      const result = classifyBulkResult(response, pending);
      rejected.push(...result.rejected);
      pending = result.retryable;
      if (pending.length > 0) throw new RetryableBulkError(pending.length);
    }, retryOptions);

    return rejected;
  }

  // `messages` is one chunk (<= bulkSize) from a single partition.
  async function processChunk(messages, partition) {
    const entries = [];
    const dead = [];

    for (const message of messages) {
      const parsed = parseMessage(message, { topic, partition });
      if (parsed.entry) entries.push(parsed.entry);
      else dead.push(parsed.dead);
    }

    let rejected = [];
    if (entries.length > 0) rejected = await indexWithRetry(entries);

    const rejectedIds = new Set(rejected.map((r) => r.entry.id));
    for (const r of rejected) {
      dead.push({ stage: "index", error: r.error, source: r.entry.source, raw: r.entry.raw, key: null });
    }

    // A DLQ failure must fail the chunk: dropping a poison message silently is worse than retrying.
    if (dead.length > 0) await sendToDlq(dead);

    const indexed = entries.filter((e) => !rejectedIds.has(e.id));
    await Promise.all(indexed.map((e) => publishLog(e.log)));

    return { indexed: indexed.length, deadLettered: dead.length };
  }

  return { processChunk };
}

// ---- KafkaJS eachBatch glue ---------------------------------------------------

// Processes a fetched batch in bulk-sized chunks, resolving offsets after each
// chunk so a crash or shutdown mid-batch replays only the unfinished chunk.
async function handleBatch({ batch, resolveOffset, heartbeat, isRunning, isStale }, processor, bulkSize) {
  const { messages, partition } = batch;

  for (let i = 0; i < messages.length; i += bulkSize) {
    if (!isRunning() || isStale()) return;

    const chunk = messages.slice(i, i + bulkSize);
    await processor.processChunk(chunk, partition);

    resolveOffset(chunk[chunk.length - 1].offset);
    await heartbeat();
  }
}

// Builds the DLQ messages sent to Kafka.
function toDlqMessages(dead, { now = () => new Date() } = {}) {
  return dead.map((d) => ({
    key: d.key,
    value: JSON.stringify({ stage: d.stage, error: d.error, source: d.source, raw: d.raw, failedAt: now().toISOString() }),
  }));
}

module.exports = {
  createBatchProcessor,
  handleBatch,
  toDlqMessages,
  parseMessage,
  classifyBulkResult,
  validateLog,
};
