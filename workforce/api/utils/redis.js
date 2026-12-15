const redis = require('redis');
const logger = require('./logger');

// Same KeyDB instance + DB (1) as the other SpinForge services. Isolation is
// by key prefix — Workforce owns `employee:*` and `customer:<cid>:employees`.
const redisClient = redis.createClient({
  socket: {
    host: process.env.REDIS_HOST || 'spinforge-keydb',
    port: process.env.REDIS_PORT || 16378,
  },
  password: process.env.REDIS_PASSWORD || '',
  database: Number(process.env.REDIS_DB ?? 1),
});

redisClient.on('error', (err) => logger.error(`KeyDB error: ${err.message}`));
redisClient.on('ready', () => logger.info('KeyDB ready'));
redisClient.connect();

module.exports = redisClient;
