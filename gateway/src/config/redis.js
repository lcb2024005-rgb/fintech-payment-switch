// =============================================================================
// Redis Client
// =============================================================================
// Configures an ioredis client with reconnect strategy and event logging.
// =============================================================================

const Redis = require('ioredis');
const config = require('./index');
const logger = require('../utils/logger');

const redis = new Redis(config.redis.url, {
  maxRetriesPerRequest: 2,
  connectTimeout: 3000,
  commandTimeout: 4000,
  retryStrategy(times) {
    const delay = Math.min(times * 200, 5000);
    logger.warn(`Redis reconnecting (attempt ${times}), next retry in ${delay}ms`);
    return delay;
  },
  lazyConnect: false,
});

redis.on('connect', () => {
  logger.info('Redis client connected');
});

redis.on('ready', () => {
  logger.debug('Redis client ready');
});

redis.on('error', (err) => {
  logger.error('Redis client error', { error: err.message });
});

redis.on('close', () => {
  logger.warn('Redis connection closed');
});

/**
 * Check Redis connectivity.
 * @returns {Promise<boolean>}
 */
const healthCheck = async () => {
  try {
    const pong = await redis.ping();
    return pong === 'PONG';
  } catch {
    return false;
  }
};

module.exports = { redis, healthCheck };
