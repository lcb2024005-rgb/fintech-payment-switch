// =============================================================================
// Redis Streams — Fraud Transaction Producer
// =============================================================================
// Publishes transaction metadata to the fraud:transactions Redis Stream
// for asynchronous consumption by the Python AI engine.
// =============================================================================

const { redis } = require('../config/redis');
const config = require('../config');
const logger = require('../utils/logger');

/**
 * Publish transaction metadata to the fraud detection stream.
 * This is non-blocking (fire-and-forget) — payment flow is not delayed.
 *
 * @param {Object} transaction
 * @param {string} transaction.paymentId - Internal payment UUID
 * @param {string} transaction.userId - Sender user UUID
 * @param {number} transaction.amount - Transaction amount
 * @param {string} transaction.currency - Currency code (e.g., 'USD')
 * @param {string} transaction.ip - Client IP address
 * @param {string} [transaction.recipientId] - Recipient user UUID
 * @returns {Promise<string|null>} Redis Stream message ID or null on error
 */
const publishTransaction = async (transaction) => {
  const streamName = config.fraudStream.name;

  try {
    const messageId = await redis.xadd(
      streamName,
      '*', // Auto-generate time-ordered ID
      'payment_id', transaction.paymentId,
      'user_id', transaction.userId,
      'amount', String(transaction.amount),
      'currency', transaction.currency || 'USD',
      'ip', transaction.ip || 'unknown',
      'recipient_id', transaction.recipientId || '',
      'timestamp', String(Date.now())
    );

    logger.info('Transaction published to fraud stream', {
      streamName,
      messageId,
      paymentId: transaction.paymentId,
      amount: transaction.amount,
    });

    return messageId;
  } catch (err) {
    // Non-critical: log and continue — payment should not fail because fraud scoring is down
    logger.error('Failed to publish to fraud stream', {
      error: err.message,
      paymentId: transaction.paymentId,
    });
    return null;
  }
};

module.exports = { publishTransaction };
