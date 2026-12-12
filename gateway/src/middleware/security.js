// =============================================================================
// Security Middleware
// =============================================================================
// Request-size enforcement. SQL injection is prevented at the data layer:
// every query uses pg placeholders ($1, $2, ...), never string concatenation.
// =============================================================================

const logger = require('../utils/logger');

/**
 * Middleware: Enforce maximum JSON payload size.
 * This is a secondary defense — Express json({ limit }) is the primary guard.
 */
const payloadSizeGuard = (maxBytes = 10240) => {
  return (req, res, next) => {
    const contentLength = parseInt(req.headers['content-length'], 10);

    if (contentLength && contentLength > maxBytes) {
      logger.warn('Oversized payload rejected', {
        ip: req.ip,
        contentLength,
        maxBytes,
      });

      return res.status(413).json({
        error: 'Payload Too Large',
        message: `Request body must not exceed ${Math.round(maxBytes / 1024)}KB.`,
      });
    }

    next();
  };
};

module.exports = { payloadSizeGuard };
