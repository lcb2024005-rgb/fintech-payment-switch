// =============================================================================
// JWT Authentication Middleware
// =============================================================================
// Extracts and verifies the Bearer token from the Authorization header.
// Attaches decoded user payload to req.user for downstream use.
// =============================================================================

const jwt = require('jsonwebtoken');
const config = require('../config');
const logger = require('../utils/logger');

/**
 * Middleware: Verify JWT token from Authorization header.
 * Expects format: "Bearer <token>"
 */
const authenticate = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        error: 'Authentication required',
        message: 'Missing or malformed Authorization header. Expected: Bearer <token>',
      });
    }

    const token = authHeader.split(' ')[1];

    if (!token) {
      return res.status(401).json({
        error: 'Authentication required',
        message: 'Token not provided',
      });
    }

    const decoded = jwt.verify(token, config.jwt.secret);

    // Attach user info to request object
    req.user = {
      id: decoded.id,
      email: decoded.email,
    };

    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({
        error: 'Token expired',
        message: 'Your session has expired. Please login again or refresh your token.',
      });
    }

    if (err.name === 'JsonWebTokenError') {
      logger.warn('Invalid JWT token presented', { error: err.message, ip: req.ip });
      return res.status(401).json({
        error: 'Invalid token',
        message: 'The provided token is invalid.',
      });
    }

    logger.error('Authentication error', { error: err.message });
    return res.status(500).json({
      error: 'Authentication error',
      message: 'An internal error occurred during authentication.',
    });
  }
};

module.exports = { authenticate };
