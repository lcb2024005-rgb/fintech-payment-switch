// =============================================================================
// Global Error Handler Middleware
// =============================================================================
// Catches all unhandled errors, logs them, and returns a sanitized response.
// Stack traces are only included in development mode.
// =============================================================================

const config = require('../config');
const logger = require('../utils/logger');
const { DatabaseUnavailable } = require('../utils/databaseError');

/**
 * Express error-handling middleware (4 arguments required).
 */
// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, _next) => {
  if (err instanceof DatabaseUnavailable) {
    // Authentication can fail before key validation. A commit can succeed
    // even when its acknowledgement never reaches the gateway.
    const keyed = req.method === 'POST' && req.get('Idempotency-Key');
    logger.warn('Database unavailable', { method: req.method, code: err.cause?.code });
    return res.status(503).set({ 'Retry-After': '1', 'Cache-Control': 'no-store' }).json({
      error: 'Service Unavailable',
      code: 'DATABASE_UNAVAILABLE',
      message: keyed
        ? 'Confirmation unavailable. Retry with the same Idempotency-Key and request body.'
        : 'The service is temporarily unavailable. Please try again later.',
    });
  }

  // Default to 500 if no status code is set
  const statusCode = err.statusCode || err.status || 500;
  const isServerError = statusCode >= 500;

  // Log the error
  if (isServerError) {
    logger.error('Unhandled server error', {
      error: err.message,
      stack: err.stack,
      path: req.path,
      method: req.method,
      ip: req.ip,
      statusCode,
    });
  } else {
    logger.warn('Client error', {
      error: err.message,
      path: req.path,
      method: req.method,
      statusCode,
    });
  }

  // Build response
  const response = {
    error: isServerError ? 'Internal Server Error' : err.message || 'An error occurred',
    message: isServerError
      ? 'An unexpected error occurred. Please try again later.'
      : err.message,
  };

  // Include stack trace in development only
  if (config.env === 'development' && err.stack) {
    response.stack = err.stack;
  }

  // Include error code if available
  if (err.code && !isServerError) {
    response.code = err.code;
  }

  res.status(statusCode).json(response);
};

module.exports = { errorHandler };
