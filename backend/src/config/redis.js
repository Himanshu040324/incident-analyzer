const Redis = require("ioredis");
const config = require("./env");

const redisClient = new Redis({ host: config.redis.host, port: config.redis.port });

module.exports = redisClient;
