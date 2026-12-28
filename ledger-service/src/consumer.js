// =============================================================================
// Redis Streams Consumer — Ledger Settlements
// =============================================================================
// Consumes approved transaction messages from the ledger:settlements stream
// using XREADGROUP consumer groups for reliable, at-least-once processing.
// Delegates each message to the settlement engine for double-entry execution.
// =============================================================================

const Redis = require('ioredis');
const config = require('./config');
const logger = require('./logger');
const { settle } = require('./settlement');

let redis = null;
let running = false;

/**
 * Initialize the Redis connection and ensure the consumer group exists.
 */
const connect = async () => {
  redis = new Redis(config.redis.url, {
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
      const delay = Math.min(times * 200, 5000);
      logger.warn(`Redis reconnecting (attempt ${times}), next retry in ${delay}ms`);
      return delay;
    },
    lazyConnect: false,
  });

  redis.on('error', (err) => {
    logger.error('Redis client error', { error: err.message });
  });

  // Create consumer group (idempotent — BUSYGROUP means it already exists)
  try {
    await redis.xgroup(
      'CREATE',
      config.ledgerStream.name,
      config.ledgerStream.consumerGroup,
      '0',
      'MKSTREAM'
    );
    logger.info('Created consumer group "%s" on stream "%s"',
      config.ledgerStream.consumerGroup,
      config.ledgerStream.name
    );
  } catch (err) {
    if (err.message && err.message.includes('BUSYGROUP')) {
      logger.debug('Consumer group "%s" already exists', config.ledgerStream.consumerGroup);
    } else {
      throw err;
    }
  }
};

/**
 * Start the consumer loop.
 * Reads messages from the Redis stream and processes each through
 * the settlement engine. ACKs on success, leaves in PEL on failure.
 */
const start = async () => {
  await connect();
  running = true;

  const { name: stream, consumerGroup, consumerName, batchSize, blockMs } = config.ledgerStream;

  logger.info('Ledger settlement consumer started', {
    stream,
    consumerGroup,
    consumerName,
    batchSize,
    blockMs,
  });

  let cursor = '0-0';
  while (running) {
    try {
      // XREADGROUP — block for messages, process in batches
      // Redis 7. Recover work left pending by crashed or disconnected consumers.
      const [next, claimed] = await redis.xautoclaim(
        stream, consumerGroup, consumerName, 60000, cursor, 'COUNT', batchSize);
      cursor = next;
      const results = claimed.length ? [[stream, claimed]] : await redis.xreadgroup(
        'GROUP', consumerGroup, consumerName,
        'COUNT', batchSize,
        'BLOCK', blockMs,
        'STREAMS', stream, '>'
      );

      await redis.set(stream + ':heartbeat', '1', 'EX', 45);
      if (!results) {
        continue; // Timeout — no messages, loop again
      }

      for (const [, messages] of results) {
        for (const [messageId, fields] of messages) {
          // Convert flat array [key, val, key, val, ...] to object
          const message = {};
          for (let i = 0; i < fields.length; i += 2) {
            message[fields[i]] = fields[i + 1];
          }

          logger.debug('Processing settlement message %s', messageId, message);

          const success = await settle(message);

          if (!success && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(message.payment_id || '')) {
            await redis.xadd(stream + ':dlq', '*', 'message_id', messageId, 'error', 'invalid payment id');
          } else if (!success) {
            logger.warn('Settlement failed, retaining for recovery', { messageId });
            continue;
          }
          // These work queues each have a single consumer group. The database
          // retains the durable record, so acknowledged messages can be removed.
          await redis.xack(stream, consumerGroup, messageId);
          await redis.xdel(stream, messageId);
        }
      }
    } catch (err) {
      if (!running) break;
      if (err.message && err.message.includes('NOGROUP')) {
        logger.error('Consumer group does not exist — recreating...');
        redis.disconnect();
        await connect();
      } else {
        logger.error('Consumer loop error', { error: err.message });
        // Brief pause before retrying to avoid tight error loops
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }
};

/**
 * Stop the consumer loop and close the Redis connection.
 */
const stop = async () => {
  running = false;
  if (redis) {
    await redis.quit();
    logger.info('Redis connection closed');
  }
};

/**
 * Check Redis connectivity.
 * @returns {Promise<boolean>}
 */
const redisHealthCheck = async () => {
  try {
    if (!redis) return false;
    const pong = await redis.ping();
    return pong === 'PONG';
  } catch {
    return false;
  }
};

module.exports = { start, stop, redisHealthCheck };
