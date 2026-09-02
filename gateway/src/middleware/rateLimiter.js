// =============================================================================
// Sliding-Window Rate Limiter Middleware
// =============================================================================
// Uses Redis sorted sets to implement a sliding-window rate limiter.
// Each request timestamp is stored as a score; expired entries are pruned.
// =============================================================================

const { redis } = require('../config/redis');
const config = require('../config');
const logger = require('../utils/logger');

/**
 * Creates a sliding-window rate limiter middleware.
 * @param {Object} [options]
 * @param {number} [options.windowMs] - Window duration in milliseconds
 * @param {number} [options.maxRequests] - Maximum requests allowed per window
 * @param {string} [options.keyPrefix] - Redis key prefix
 * @returns {Function} Express middleware
 */
const rateLimiter = (options = {}) => {
  const windowMs = options.windowMs || config.rateLimit.windowMs;
  const maxRequests = options.maxRequests || config.rateLimit.maxRequests;
  const keyPrefix = options.keyPrefix || 'ratelimit';

  return async (req, res, next) => {
    const clientIp = req.ip || req.connection.remoteAddress;
    const key = `${keyPrefix}:${clientIp}`;
    const now = Date.now();
    const windowStart = now - windowMs;

    try {
      // Execute all operations in a Redis pipeline for atomicity
      const pipeline = redis.pipeline();

      // Remove expired entries outside the current window
      pipeline.zremrangebyscore(key, 0, windowStart);

      // Count remaining entries (requests within the window)
      pipeline.zcard(key);

      // Add current request timestamp
      pipeline.zadd(key, now, `${now}:${Math.random()}`);

      // Set key expiry to auto-cleanup
      pipeline.pexpire(key, windowMs);

      const results = await pipeline.exec();
      const requestCount = results[1][1]; // zcard result

      // Set rate limit headers
      res.set({
        'X-RateLimit-Limit': maxRequests,
        'X-RateLimit-Remaining': Math.max(0, maxRequests - requestCount - 1),
        'X-RateLimit-Reset': new Date(now + windowMs).toISOString(),
      });

      if (requestCount >= maxRequests) {
        const retryAfterSec = Math.ceil(windowMs / 1000);

        logger.warn('Rate limit exceeded', {
          ip: clientIp,
          requests: requestCount,
          limit: maxRequests,
          window: `${windowMs}ms`,
        });

        return res.status(429).json({
          error: 'Too Many Requests',
          message: `Rate limit exceeded. Maximum ${maxRequests} requests per ${retryAfterSec} seconds.`,
          retryAfter: retryAfterSec,
        });
      }

      next();
    } catch (err) {
      // Fail open: if Redis is down, allow the request through
      logger.error('Rate limiter error (failing open)', { error: err.message });
      next();
    }
  };
};

module.exports = { rateLimiter };
