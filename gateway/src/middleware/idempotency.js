// =============================================================================
// Idempotency Middleware (Postgres-Backed)
// =============================================================================
// Guarantees exactly-once payment execution using a durable Postgres table.
// Stores the idempotency key alongside a SHA-256 hash of the request payload.
//
// Behaviour:
//   1. Missing Idempotency-Key header → 400
//   2. Key exists, payload hash matches, status='completed' → return cached response
//   3. Key exists, payload hash differs → 409 Conflict
//   4. Key exists, status='processing' → 409 (in-flight duplicate)
//   5. Key is new → INSERT row, proceed, update with response on completion
// =============================================================================

const crypto = require('crypto');
const { getClient } = require('../config/database');
const logger = require('../utils/logger');

/**
 * Compute a deterministic SHA-256 hash of the request body.
 * Ensures that two requests with the same key but different payloads are rejected.
 */
const hashPayload = (body) => {
  const normalized = JSON.stringify(body || {});
  return crypto.createHash('sha256').update(normalized).digest('hex');
};

/**
 * Middleware: Enforce Postgres-backed idempotency on payment endpoints.
 */
const idempotency = async (req, res, next) => {
  const idempotencyKey = req.headers['idempotency-key'];

  // ── Guard: header required ──────────────────────────────────────────────
  if (!idempotencyKey) {
    return res.status(400).json({
      error: 'Missing Idempotency-Key',
      message: 'Payment requests require an Idempotency-Key header (UUID v4 recommended).',
    });
  }

  const payloadHash = hashPayload(req.body);
  let client;

  try {
    client = await getClient();

    // ── Check for existing key ────────────────────────────────────────────
    const existing = await client.query(
      'SELECT key, payload_hash, status, response_code, response_body FROM idempotency_keys WHERE key = $1',
      [idempotencyKey]
    );

    if (existing.rows.length > 0) {
      const row = existing.rows[0];

      // Payload mismatch → 409 Conflict
      if (row.payload_hash !== payloadHash) {
        client.release();
        logger.warn('Idempotency key reused with different payload', {
          idempotencyKey,
          ip: req.ip,
        });
        return res.status(409).json({
          error: 'Conflict',
          message: 'This Idempotency-Key has already been used with a different request payload.',
        });
      }

      // Already completed → return cached response
      if (row.status === 'completed' && row.response_body) {
        client.release();
        logger.info('Idempotent request — returning cached response', {
          idempotencyKey,
          ip: req.ip,
        });
        return res.status(row.response_code || 200).json(row.response_body);
      }

      // Still processing → reject concurrent duplicate
      if (row.status === 'processing') {
        client.release();
        logger.warn('Idempotent request — duplicate in-flight', {
          idempotencyKey,
          ip: req.ip,
        });
        return res.status(409).json({
          error: 'Conflict',
          message: 'A request with this Idempotency-Key is currently being processed. Please retry shortly.',
        });
      }
    }

    // ── New key → insert as 'processing' ──────────────────────────────────
    await client.query(
      `INSERT INTO idempotency_keys (key, payload_hash, status)
       VALUES ($1, $2, 'processing')
       ON CONFLICT (key) DO NOTHING`,
      [idempotencyKey, payloadHash]
    );

    client.release();

    // ── Intercept response to persist the result ──────────────────────────
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      // Fire-and-forget: update the idempotency row with the response
      const updateQuery = `
        UPDATE idempotency_keys
        SET status = 'completed', response_code = $1, response_body = $2
        WHERE key = $3
      `;
      // Use the pool directly (client was released)
      const { query: poolQuery } = require('../config/database');
      poolQuery(updateQuery, [res.statusCode, JSON.stringify(body), idempotencyKey])
        .catch((err) => {
          logger.error('Failed to persist idempotency response', { error: err.message });
        });

      return originalJson(body);
    };

    // Attach key to request for downstream use
    req.idempotencyKey = idempotencyKey;

    next();
  } catch (err) {
    if (client) client.release();

    // Mark as failed so retries can proceed
    const { query: poolQuery } = require('../config/database');
    poolQuery(
      "UPDATE idempotency_keys SET status = 'failed' WHERE key = $1",
      [idempotencyKey]
    ).catch(() => {});

    logger.error('Idempotency middleware error', { error: err.message });
    next(err);
  }
};

module.exports = { idempotency };
