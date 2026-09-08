// =============================================================================
// Outbox Event Dispatcher
// =============================================================================
// Background worker that polls the outbox_events table and reliably publishes
// events to Redis Streams. Uses SELECT ... FOR UPDATE SKIP LOCKED to prevent
// duplicate processing across multiple gateway instances.
//
// Guarantees: Events co-committed with payment data are eventually published
// to Redis, even if the gateway crashes between COMMIT and XADD.
// =============================================================================

const { getClient } = require('../config/database');
const { redis } = require('../config/redis');
const config = require('../config');
const logger = require('../utils/logger');

const POLL_INTERVAL_MS = 5000; // 5 seconds
const BATCH_SIZE = 20;
const MAX_ATTEMPTS = 5;

let intervalHandle = null;

/**
 * Process a single batch of pending outbox events.
 * Uses SELECT ... FOR UPDATE SKIP LOCKED for safe concurrent polling.
 */
const processBatch = async () => {
  let client;

  try {
    client = await getClient();
    await client.query('BEGIN');

    // Fetch pending events with row-level lock (skip already-locked rows)
    const result = await client.query(
      `SELECT id, event_type, payload, attempts
       FROM outbox_events
       WHERE status = 'pending'
       ORDER BY created_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [BATCH_SIZE]
    );

    if (result.rows.length === 0) {
      await client.query('COMMIT');
      client.release();
      return;
    }

    for (const row of result.rows) {
      try {
        const payload = typeof row.payload === 'string'
          ? JSON.parse(row.payload)
          : row.payload;

        // Publish to the appropriate Redis stream based on event type
        const streamName = getStreamName(row.event_type);

        await redis.xadd(
          streamName,
          '*',
          'payment_id', payload.paymentId || '',
          'user_id', payload.userId || '',
          'amount', String(payload.amount || 0),
          'currency', payload.currency || 'USD',
          'ip', payload.ip || 'unknown',
          'recipient_id', payload.recipientId || '',
          'timestamp', String(payload.timestamp || Date.now())
        );

        // Mark as processed
        await client.query(
          `UPDATE outbox_events
           SET status = 'processed', processed_at = NOW()
           WHERE id = $1`,
          [row.id]
        );

        logger.debug('Outbox event published', {
          eventId: row.id,
          eventType: row.event_type,
          stream: streamName,
        });
      } catch (publishErr) {
        // Increment attempt counter
        const newAttempts = (row.attempts || 0) + 1;

        if (newAttempts >= MAX_ATTEMPTS) {
          await client.query(
            `UPDATE outbox_events
             SET status = 'failed', attempts = $1, processed_at = NOW()
             WHERE id = $2`,
            [newAttempts, row.id]
          );
          logger.error('Outbox event permanently failed after max attempts', {
            eventId: row.id,
            attempts: newAttempts,
            error: publishErr.message,
          });
        } else {
          await client.query(
            `UPDATE outbox_events SET attempts = $1 WHERE id = $2`,
            [newAttempts, row.id]
          );
          logger.warn('Outbox event publish failed, will retry', {
            eventId: row.id,
            attempt: newAttempts,
            error: publishErr.message,
          });
        }
      }
    }

    await client.query('COMMIT');
    client.release();

    if (result.rows.length > 0) {
      logger.info('Outbox dispatcher processed %d events', result.rows.length);
    }
  } catch (err) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
    logger.error('Outbox dispatcher batch error', { error: err.message });
  }
};

/**
 * Map event types to Redis stream names.
 */
const getStreamName = (eventType) => {
  switch (eventType) {
    case 'fraud_check':
      return config.fraudStream.name;
    default:
      return config.fraudStream.name;
  }
};

/**
 * Start the outbox dispatcher (polling loop).
 */
const start = () => {
  if (intervalHandle) {
    logger.warn('Outbox dispatcher already running');
    return;
  }

  intervalHandle = setInterval(processBatch, POLL_INTERVAL_MS);

  logger.info('Outbox dispatcher started', {
    pollIntervalMs: POLL_INTERVAL_MS,
    batchSize: BATCH_SIZE,
    maxAttempts: MAX_ATTEMPTS,
  });
};

/**
 * Stop the outbox dispatcher.
 */
const stop = () => {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    logger.info('Outbox dispatcher stopped');
  }
};

module.exports = { start, stop, processBatch };
