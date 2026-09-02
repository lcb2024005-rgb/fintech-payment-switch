// =============================================================================
// Idempotency Middleware
// =============================================================================
// Uses Redis SETNX (SET NX) to implement distributed locks for preventing
// duplicate payment processing from client retries or double-clicks.
// =============================================================================

const { redis } = require('../config/redis');
const logger = require('../utils/logger');

const IDEMPOTENCY_TTL = 86400; // 24 hours in seconds
const LOCK_TTL = 30; // 30 second lock for in-flight requests

/**
 * Middleware: Enforce idempotency on payment endpoints.
 * Reads the `Idempotency-Key` header. If the key has been seen before,
 * returns the cached response. If new, locks and allows the request.
 */
const idempotency = async (req, res, next) => {
  const idempotencyKey = req.headers['idempotency-key'];

  // If no idempotency key is provided, skip this middleware
  if (!idempotencyKey) {
    return res.status(400).json({
      error: 'Missing Idempotency-Key',
      message: 'Payment requests require an Idempotency-Key header (UUID v4 recommended).',
    });
  }

  const cacheKey = `idempotency:${idempotencyKey}`;
  const lockKey = `idempotency:lock:${idempotencyKey}`;

  try {
    // Check if a response is already cached for this key
    const cachedResponse = await redis.get(cacheKey);

    if (cachedResponse) {
      logger.info('Idempotent request — returning cached response', {
        idempotencyKey,
        ip: req.ip,
      });

      const parsed = JSON.parse(cachedResponse);
      return res.status(parsed.statusCode).json(parsed.body);
    }

    // Attempt to acquire a distributed lock (SETNX with TTL)
    const lockAcquired = await redis.set(lockKey, '1', 'NX', 'EX', LOCK_TTL);

    if (!lockAcquired) {
      // Another request with the same key is currently being processed
      logger.warn('Idempotent request — duplicate in-flight', {
        idempotencyKey,
        ip: req.ip,
      });

      return res.status(409).json({
        error: 'Conflict',
        message: 'A request with this Idempotency-Key is currently being processed. Please retry shortly.',
      });
    }

    // Intercept the response to cache it
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      // Cache the response for future duplicate requests
      const responseToCache = JSON.stringify({
        statusCode: res.statusCode,
        body,
      });

      redis
        .set(cacheKey, responseToCache, 'EX', IDEMPOTENCY_TTL)
        .then(() => redis.del(lockKey))
        .catch((err) => {
          logger.error('Failed to cache idempotent response', { error: err.message });
        });

      return originalJson(body);
    };

    // Attach the idempotency key to the request for downstream use
    req.idempotencyKey = idempotencyKey;

    next();
  } catch (err) {
    // Clean up lock on error
    await redis.del(lockKey).catch(() => {});

    logger.error('Idempotency middleware error', { error: err.message });
    next(err);
  }
};

module.exports = { idempotency };
