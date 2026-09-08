// =============================================================================
// Double-Entry Settlement Engine
// =============================================================================
// Executes atomic Postgres transactions that debit the sender's wallet,
// credit the recipient's wallet, insert an immutable settlement record,
// and update the ledger entry status to 'settled'.
//
// Every settlement is wrapped in a serializable transaction with row-level
// locking (SELECT ... FOR UPDATE) to prevent race conditions.
// =============================================================================

const { Pool } = require('pg');
const config = require('./config');
const logger = require('./logger');

// ── PostgreSQL Connection Pool ───────────────────────────────────────────────
const pool = new Pool({
  connectionString: config.database.url,
  max: config.database.poolSize,
  idleTimeoutMillis: config.database.idleTimeoutMs,
  connectionTimeoutMillis: config.database.connectionTimeoutMs,
});

pool.on('connect', () => {
  logger.debug('New PostgreSQL client connected');
});

pool.on('error', (err) => {
  logger.error('Unexpected PostgreSQL pool error', { error: err.message });
});

/**
 * Execute a double-entry settlement for an approved transaction.
 *
 * Performs the following atomic operations:
 * 1. Lock sender wallet (SELECT ... FOR UPDATE)
 * 2. Lock recipient wallet (SELECT ... FOR UPDATE)
 * 3. Validate sufficient sender balance
 * 4. Debit sender: balance -= amount
 * 5. Credit recipient: balance += amount
 * 6. Insert immutable settlement record
 * 7. Update ledger_entries status to 'settled'
 *
 * @param {Object} message - Settlement message from Redis stream
 * @param {string} message.payment_id - Payment UUID
 * @param {string} message.sender_id - Sender user UUID
 * @param {string} message.recipient_id - Recipient user UUID
 * @param {string} message.amount - Transaction amount (string from Redis)
 * @param {string} message.currency - Currency code
 * @param {string} message.fraud_score - Fraud score (string from Redis)
 * @returns {Promise<boolean>} true if settled successfully
 */
const settle = async (message) => {
  const {
    payment_id: paymentId,
    sender_id: senderId,
    recipient_id: recipientId,
    amount: amountStr,
    currency,
    fraud_score: fraudScoreStr,
  } = message;

  const amount = parseFloat(amountStr);
  const fraudScore = parseFloat(fraudScoreStr) || null;

  if (!paymentId || !senderId || !recipientId || isNaN(amount) || amount <= 0) {
    logger.error('Invalid settlement message — missing required fields', {
      paymentId, senderId, recipientId, amount,
    });
    return false;
  }

  const client = await pool.connect();

  try {
    // ── BEGIN Atomic Transaction ─────────────────────────────────────────
    await client.query('BEGIN');

    // Check if already settled (idempotency guard)
    const existing = await client.query(
      'SELECT id FROM settlements WHERE payment_id = $1',
      [paymentId]
    );

    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      logger.warn('Settlement already exists for payment %s — skipping (idempotent)', paymentId);
      return true; // Already settled, ACK the message
    }

    // ── Lock sender wallet ──────────────────────────────────────────────
    const senderWallet = await client.query(
      'SELECT id, balance FROM wallets WHERE user_id = $1 FOR UPDATE',
      [senderId]
    );

    if (senderWallet.rows.length === 0) {
      await client.query('ROLLBACK');
      logger.error('Sender wallet not found for settlement', { paymentId, senderId });
      return false;
    }

    const senderBalance = parseFloat(senderWallet.rows[0].balance);

    // ── Lock recipient wallet ───────────────────────────────────────────
    const recipientWallet = await client.query(
      'SELECT id, balance FROM wallets WHERE user_id = $1 FOR UPDATE',
      [recipientId]
    );

    if (recipientWallet.rows.length === 0) {
      await client.query('ROLLBACK');
      logger.error('Recipient wallet not found for settlement', { paymentId, recipientId });
      return false;
    }

    // ── Validate sufficient balance ─────────────────────────────────────
    if (senderBalance < amount) {
      await client.query('ROLLBACK');
      logger.error('Insufficient sender balance for settlement', {
        paymentId,
        senderId,
        senderBalance,
        amount,
      });
      return false;
    }

    // ── DEBIT sender ────────────────────────────────────────────────────
    await client.query(
      'UPDATE wallets SET balance = balance - $1, updated_at = NOW() WHERE user_id = $2',
      [amount, senderId]
    );

    // ── CREDIT recipient ────────────────────────────────────────────────
    await client.query(
      'UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE user_id = $2',
      [amount, recipientId]
    );

    // ── Insert settlement record ────────────────────────────────────────
    await client.query(
      `INSERT INTO settlements (payment_id, sender_id, recipient_id, amount, currency, fraud_score)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [paymentId, senderId, recipientId, amount, currency || 'USD', fraudScore]
    );

    // ── Update ledger entry status ──────────────────────────────────────
    await client.query(
      'UPDATE ledger_entries SET status = $1 WHERE payment_id = $2',
      ['settled', paymentId]
    );

    // ── COMMIT ──────────────────────────────────────────────────────────
    await client.query('COMMIT');

    logger.info('Settlement completed', {
      paymentId,
      senderId,
      recipientId,
      amount,
      currency: currency || 'USD',
      fraudScore,
    });

    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Settlement transaction failed, rolled back', {
      paymentId,
      error: err.message,
    });
    return false;
  } finally {
    client.release();
  }
};

/**
 * Check database connectivity.
 * @returns {Promise<boolean>}
 */
const healthCheck = async () => {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
};

/**
 * Close the connection pool.
 */
const close = async () => {
  await pool.end();
  logger.info('PostgreSQL pool closed');
};

module.exports = { settle, healthCheck, close, pool };
