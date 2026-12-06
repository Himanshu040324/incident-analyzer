const logger = require("./logger");

// Runs a long-lived service as its own process: fail fast on startup errors so a
// supervisor (docker, systemd, pm2) can restart it, and shut down cleanly on signals.
function runService(name, { start, stop }) {
  let closing = false;

  async function shutdown(signal) {
    if (closing) return;
    closing = true;
    logger.info(`${name}: ${signal} received, shutting down`);

    const force = setTimeout(() => {
      logger.error(`${name}: shutdown timed out, forcing exit`);
      process.exit(1);
    }, 10000);
    force.unref();

    try {
      await stop();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, `${name}: error during shutdown`);
      process.exit(1);
    }
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("unhandledRejection", (err) => {
    logger.fatal({ err }, `${name}: unhandled rejection`);
    process.exit(1);
  });

  return start().catch((err) => {
    logger.fatal({ err }, `${name} failed to start`);
    process.exit(1);
  });
}

module.exports = { runService };
