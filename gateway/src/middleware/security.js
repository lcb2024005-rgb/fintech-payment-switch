// =============================================================================
// Security Middleware
// =============================================================================
// Inspects incoming request payloads for SQL injection patterns and other
// malicious content before they reach the database layer.
// =============================================================================

const logger = require('../utils/logger');

// Common SQL injection patterns to detect
const SQL_INJECTION_PATTERNS = [
  /(\b(SELECT|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|EXEC|EXECUTE)\b.*\b(FROM|INTO|TABLE|DATABASE|SET|WHERE)\b)/i,
  /(\b(UNION)\b\s+\b(ALL\s+)?SELECT\b)/i,
  /(\b(OR|AND)\b\s+[\d'"].*=.*[\d'"])/i,
  /(--|#|\/\*|\*\/)/,
  /(\b(SLEEP|BENCHMARK|WAITFOR|DELAY)\b\s*\()/i,
  /(';|";|`;\s*(DROP|DELETE|UPDATE|INSERT))/i,
  /(\bINFORMATION_SCHEMA\b)/i,
  /(\bSYSOBJECTS\b|\bSYSCOLUMNS\b)/i,
  /(\bxp_cmdshell\b|\bsp_executesql\b)/i,
  /(\b(CHAR|NCHAR|VARCHAR|NVARCHAR)\s*\(\s*\d+\s*\))/i,
];

/**
 * Recursively scan an object's values for SQL injection patterns.
 * @param {*} value - Value to inspect
 * @returns {{ isSafe: boolean, pattern: string|null }}
 */
const scanValue = (value) => {
  if (typeof value === 'string') {
    for (const pattern of SQL_INJECTION_PATTERNS) {
      if (pattern.test(value)) {
        return { isSafe: false, pattern: pattern.toString() };
      }
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value)) {
      const result = scanValue(value[key]);
      if (!result.isSafe) {
        return result;
      }
    }
  }
  return { isSafe: true, pattern: null };
};

/**
 * Middleware: Scan request body, query params, and URL params for SQLi patterns.
 */
const sqlInjectionGuard = (req, res, next) => {
  const targets = [
    { name: 'body', data: req.body },
    { name: 'query', data: req.query },
    { name: 'params', data: req.params },
  ];

  for (const target of targets) {
    if (target.data && Object.keys(target.data).length > 0) {
      const result = scanValue(target.data);

      if (!result.isSafe) {
        logger.warn('SQL injection attempt detected', {
          ip: req.ip,
          path: req.path,
          method: req.method,
          source: target.name,
          pattern: result.pattern,
        });

        return res.status(400).json({
          error: 'Bad Request',
          message: 'Request contains potentially malicious content and has been rejected.',
        });
      }
    }
  }

  next();
};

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

module.exports = { sqlInjectionGuard, payloadSizeGuard };
