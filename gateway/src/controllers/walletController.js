// =============================================================================
// Wallet Controller
// =============================================================================
// Handles wallet balance queries and top-up operations.
// =============================================================================

const { getClient, query } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const logger = require('../utils/logger');

/**
 * GET /api/v1/wallets/:id
 * Get wallet balance for the authenticated user.
 */
const getBalance = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const walletId = req.params.id;

    const result = await query(
      'SELECT id, user_id, balance, currency, updated_at FROM wallets WHERE (id = $1 OR user_id = $1) AND user_id = $2',
      [walletId, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: 'Not Found',
        message: 'Wallet not found or access denied.',
      });
    }

    const wallet = result.rows[0];

    res.json({
      wallet: {
        id: wallet.id,
        userId: wallet.user_id,
        balance: parseFloat(wallet.balance),
        currency: wallet.currency,
        updatedAt: wallet.updated_at,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/wallets/:id/topup
 * Add funds to the authenticated user's wallet.
 * Wraps in an atomic transaction with a ledger entry.
 */
const topUp = async (req, res, next) => {
  const client = await getClient();
  const paymentId = uuidv4();

  try {
    const userId = req.user.id;
    const walletId = req.params.id;
    const { amount } = req.body;

    // Validate amount
    const topUpAmount = parseFloat(amount);
    if (isNaN(topUpAmount) || topUpAmount <= 0) {
      return res.status(400).json({
        error: 'Validation Error',
        message: 'Amount must be a positive number.',
      });
    }

    if (topUpAmount > 100000) {
      return res.status(400).json({
        error: 'Validation Error',
        message: 'Maximum top-up amount is $100,000.',
      });
    }

    // ── BEGIN Atomic Transaction ─────────────────────────────────────────
    await client.query('BEGIN');

    // Verify wallet belongs to user and lock it
    const walletResult = await client.query(
      'SELECT id, user_id, balance FROM wallets WHERE (id = $1 OR user_id = $1) AND user_id = $2 FOR UPDATE',
      [walletId, userId]
    );

    if (walletResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        error: 'Not Found',
        message: 'Wallet not found or access denied.',
      });
    }

    // Credit the wallet
    const updateResult = await client.query(
      'UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE user_id = $2 RETURNING balance',
      [topUpAmount, userId]
    );

    // Create ledger entry for the top-up
    await client.query(
      `INSERT INTO ledger_entries 
        (payment_id, recipient_id, amount, currency, type, status, idempotency_key, description)
       VALUES ($1, $2, $3, 'USD', 'topup', 'completed', $4, 'Wallet top-up')`,
      [paymentId, userId, topUpAmount, req.idempotencyKey || null]
    );

    // ── COMMIT ───────────────────────────────────────────────────────────
    await client.query('COMMIT');

    const newBalance = parseFloat(updateResult.rows[0].balance);

    logger.info('Wallet topped up', {
      userId,
      amount: topUpAmount,
      newBalance,
    });

    res.json({
      message: 'Wallet topped up successfully',
      wallet: {
        userId,
        amountAdded: topUpAmount,
        newBalance,
        currency: 'USD',
      },
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Wallet top-up failed', { error: err.message });
    next(err);
  } finally {
    client.release();
  }
};

module.exports = { getBalance, topUp };
