const { randomUUID } = require('node:crypto');
const { redis } = require('../config/redis');
const config = require('../config');

// Remove expired entries, check capacity and insert atomically across replicas.
// Rejected requests never consume memory or extend the window.
const windowScript = `
  local now = tonumber(ARGV[1])
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now-tonumber(ARGV[2]))
  local used = redis.call('ZCARD', KEYS[1])
  if used >= tonumber(ARGV[3]) then return -1 end
  redis.call('ZADD', KEYS[1], now, ARGV[4])
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return used+1`;

function rateLimiter({ windowMs = config.rateLimit.windowMs, maxRequests = config.rateLimit.maxRequests,
  keyPrefix = 'ratelimit' } = {}) {
  return async (req, res, next) => {
    try {
      const count = await redis.eval(windowScript, 1, keyPrefix + ':' + req.ip,
        Date.now(), windowMs, maxRequests, randomUUID());
      res.set('X-RateLimit-Limit', String(maxRequests));
      res.set('X-RateLimit-Remaining', String(count < 0 ? 0 : maxRequests - count));
      if (count < 0) {
        const retryAfter = Math.ceil(windowMs / 1000);
        res.set('Retry-After', String(retryAfter));
        return res.status(429).json({ error: 'Too Many Requests', retryAfter });
      }
      return next();
    } catch {
      return res.status(503).json({ error: 'Authentication temporarily unavailable' });
    }
  };
}

module.exports = { rateLimiter };
