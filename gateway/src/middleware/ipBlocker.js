// =============================================================================
// IP Blocker Middleware
// =============================================================================
// Checks Redis for blacklisted IPs written by the AI fraud detection engine.
// Blocks flagged connections with 403 Forbidden before reaching any handler.
// =============================================================================

const { redis } = require('../config/redis');
const logger = require('../utils/logger');

/**
 * Middleware: Check Redis for IP blacklist rules.
 * The AI engine writes keys like: block:ip:192.168.1.1
 * If the key exists, the connection is immediately dropped.
 */
const ipBlocker = async (req, res, next) => {
  const clientIp = req.ip || req.connection.remoteAddress;

  // Normalize IPv6-mapped IPv4 addresses (e.g., ::ffff:192.168.1.1 → 192.168.1.1)
  const normalizedIp = clientIp.replace(/^::ffff:/, '');

  try {
    const isBlocked = await redis.get(`block:ip:${normalizedIp}`);

    if (isBlocked) {
      logger.warn('Blocked request from blacklisted IP', {
        ip: normalizedIp,
        path: req.path,
        method: req.method,
      });

      return res.status(403).json({
        error: 'Forbidden',
        message: 'Your IP address has been blocked due to suspicious activity.',
      });
    }

    next();
  } catch (err) {
    // Fail open: if Redis is down, allow the request through
    // (defense-in-depth means other layers will still catch threats)
    logger.error('IP blocker error (failing open)', { error: err.message, ip: normalizedIp });
    next();
  }
};

module.exports = { ipBlocker };
