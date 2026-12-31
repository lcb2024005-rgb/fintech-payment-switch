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
let groupReady = false;

/**
 * Keep the same auto-reconnecting client when the stream disappears.
 */
const connect = () => {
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
};

const ensureGroup = async () => {
  // Start at zero so messages published during recovery are not skipped.
  // BUSYGROUP can also mean a previous CREATE succeeded but its reply was lost.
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
    if (/^(?:ERR )?BUSYGROUP\b/.test(err.message)) {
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
  connect();
  groupReady = false;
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
      if (!groupReady) {
        await ensureGroup();
        if (!running) break;
        cursor = '0-0';
        groupReady = true;
      }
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
      if (groupReady && /^(?:ERR )?NOGROUP\b/.test(err.message)) {
        logger.warn('Recreating missing settlement group', { stream, consumerGroup });
        // Run CREATE inside the retry loop so a second outage cannot kill it.
        groupReady = false;
      } else {
        if (!groupReady && /^(NOAUTH|WRONGPASS|NOPERM|WRONGTYPE)\b/.test(err.message)) throw err;
        logger.error('Consumer loop error', { error: err.message, groupReady });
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
  groupReady = false;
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
    if (!redis || !running || !groupReady) return false;
    const pong = await redis.ping();
    return pong === 'PONG';
  } catch {
    return false;
  }
};

module.exports = { start, stop, redisHealthCheck };
