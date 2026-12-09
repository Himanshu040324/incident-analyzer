// Links new incidents shortly AFTER they open, not at the instant they open.
//
// Why: the evidence lives in Elasticsearch, and the logs that explain an incident were
// written a few hundred ms before it fired. The indexer batches and Elasticsearch only
// refreshes once a second, so at creation time that evidence is often not searchable yet.
//
// Why a sweeper and not setTimeout: the "to do" marker (linkedAt: null) lives on the
// incident in MongoDB, so a restart between creation and linking loses nothing.
// Linking is idempotent, so running it twice for one incident is harmless.
function createLinkSweeper({ findDue, link, markLinked, intervalMs, logger }) {
  let timer = null;
  let inFlight = Promise.resolve();
  let running = false;

  async function sweepOnce() {
    const due = await findDue();
    for (const incident of due) {
      try {
        await link(incident);
        await markLinked(incident._id);
      } catch (err) {
        // Leave linkedAt null: it is retried on the next sweep.
        logger.error({ err: err.message, incident: String(incident._id) }, "causal linking failed; will retry");
      }
    }
    return due.length;
  }

  return {
    sweepOnce,
    start() {
      timer = setInterval(() => {
        if (running) return; // never overlap sweeps
        running = true;
        inFlight = sweepOnce()
          .catch((err) => logger.error({ err: err.message }, "link sweep failed"))
          .finally(() => {
            running = false;
          });
      }, intervalMs);
    },
    async stop() {
      clearInterval(timer);
      timer = null;
      await inFlight;
    },
  };
}

module.exports = { createLinkSweeper };
