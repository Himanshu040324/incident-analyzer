const pino = require("pino");
const config = require("./config/env");

const logger = pino({
  level: config.logLevel,
  ...(config.env !== "production" && {
    transport: {
      target: "pino-pretty",
      options: { colorize: true, translateTime: "HH:MM:ss", ignore: "pid,hostname" },
    },
  }),
});

module.exports = logger;
