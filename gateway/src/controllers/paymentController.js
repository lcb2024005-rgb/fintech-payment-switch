// =============================================================================
// Payment Controller
// =============================================================================
// Handles payment creation with atomic SQL transactions, row-level locking,
// Stripe charge processing, and async fraud stream publishing.
// =============================================================================

const { v4: uuidv4 } = require('uuid');
const { getClient, query } = require('../config/database');
const { createPaymentIntent } = require('../services/paymentService');
const logger = require('../utils/logger');

/**
 * POST /api/v1/payments
 * Create a new payment with atomic SQL transaction.
 *
 * Flow:
 * 1. BEGIN transaction
 * 2. Lock sender wallet (SELECT ... FOR UPDATE)
 * 3. Validate sufficient balance
 * 4. Deduct from sender, credit recipient
 * 5. Create ledger entry
 * 6. Process Stripe charge
 * 7. Map Stripe ID to ledger
 * 8. COMMIT (or ROLLBACK on failure)
 * 9. Publish to fraud stream (async, non-blocking)
 */
const createPayment = async (req, res, next) => {
  const client = await getClient();
  const paymentId = uuidv4();

  try {
    const { recipientId, amount, currency, description } = req.body;
    const senderId = req.user.id;
    const clientIp = req.ip || req.connection.remoteAddress;

    // ── Input Validation ─────────────────────────────────────────────────
    if (!recipientId || !amount) {
      return res.status(400).json({
        error: 'Validation Error',
        message: 'recipientId and amount are required.',
      });
    }

    const paymentAmount = parseFloat(amount);

    if (isNaN(paymentAmount) || paymentAmount <= 0) {
      return res.status(400).json({
        error: 'Validation Error',
        message: 'Amount must be a positive number.',
      });
    }

    if (senderId === recipientId) {
      return res.status(400).json({
        error: 'Validation Error',
        message: 'Cannot send payment to yourself.',
      });
    }

    const paymentCurrency = (currency || 'USD').toUpperCase();

    // ── BEGIN Atomic Transaction ─────────────────────────────────────────
    await client.query('BEGIN');

    // Lock sender wallet with SELECT ... FOR UPDATE (prevents race conditions)
    const senderWalletResult = await client.query(
      'SELECT id, balance FROM wallets WHERE user_id = $1 FOR UPDATE',
      [senderId]
    );

    if (senderWalletResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        error: 'Not Found',
        message: 'Sender wallet not found.',
      });
    }

    const senderWallet = senderWalletResult.rows[0];
    const senderBalance = parseFloat(senderWallet.balance);

    // Check sufficient balance
    if (senderBalance < paymentAmount) {
      await client.query('ROLLBACK');
      return res.status(422).json({
        error: 'Insufficient Funds',
        message: `Current balance ($${senderBalance.toFixed(2)}) is insufficient for this payment ($${paymentAmount.toFixed(2)}).`,
      });
    }

    // Lock recipient wallet
    const recipientWalletResult = await client.query(
      'SELECT id, balance FROM wallets WHERE user_id = $1 FOR UPDATE',
      [recipientId]
    );

    if (recipientWalletResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        error: 'Not Found',
        message: 'Recipient wallet not found.',
      });
    }

    // ── Deduct from sender ───────────────────────────────────────────────
    await client.query(
      'UPDATE wallets SET balance = balance - $1, updated_at = NOW() WHERE user_id = $2',
      [paymentAmount, senderId]
    );

    // ── Credit recipient ─────────────────────────────────────────────────
    await client.query(
      'UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE user_id = $2',
      [paymentAmount, recipientId]
    );

    // ── Create ledger entry ──────────────────────────────────────────────
    const ledgerResult = await client.query(
      `INSERT INTO ledger_entries 
        (payment_id, sender_id, recipient_id, amount, currency, type, status, idempotency_key, description, ip_address, metadata)
       VALUES ($1, $2, $3, $4, $5, 'payment', 'pending', $6, $7, $8, $9)
       RETURNING *`,
      [
        paymentId,
        senderId,
        recipientId,
        paymentAmount,
        paymentCurrency,
        req.idempotencyKey || null,
        description || null,
        clientIp,
        JSON.stringify({ userAgent: req.headers['user-agent'] }),
      ]
    );

    // ── Process Stripe charge ────────────────────────────────────────────
    let stripePaymentIntent = null;
    try {
      stripePaymentIntent = await createPaymentIntent({
        amount: paymentAmount,
        currency: paymentCurrency,
        paymentId,
        description: description || `Payment from ${senderId} to ${recipientId}`,
      });

      // Map Stripe PaymentIntent ID to ledger entry
      await client.query(
        'UPDATE ledger_entries SET stripe_payment_intent_id = $1, status = $2 WHERE payment_id = $3',
        [stripePaymentIntent.id, 'completed', paymentId]
      );
    } catch (stripeErr) {
      // Stripe failure → mark as failed but still commit the ledger entry for audit
      logger.error('Stripe charge failed, marking payment as failed', {
        paymentId,
        error: stripeErr.message,
      });

      await client.query(
        'UPDATE ledger_entries SET status = $1 WHERE payment_id = $2',
        ['failed', paymentId]
      );

      // Reverse balance changes
      await client.query(
        'UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE user_id = $2',
        [paymentAmount, senderId]
      );
      await client.query(
        'UPDATE wallets SET balance = balance - $1, updated_at = NOW() WHERE user_id = $2',
        [paymentAmount, recipientId]
      );
    }

    // ── Insert outbox event (same ACID transaction — guaranteed delivery) ──
    const outboxPayload = {
      paymentId,
      userId: senderId,
      amount: paymentAmount,
      currency: paymentCurrency,
      ip: clientIp,
      recipientId,
      timestamp: Date.now(),
    };

    await client.query(
      `INSERT INTO outbox_events (event_type, payload, status)
       VALUES ($1, $2, 'pending')`,
      ['fraud_check', JSON.stringify(outboxPayload)]
    );

    // ── COMMIT ───────────────────────────────────────────────────────────
    await client.query('COMMIT');

    logger.info('Payment processed (outbox event queued)', {
      paymentId,
      senderId,
      recipientId,
      amount: paymentAmount,
      stripeId: stripePaymentIntent?.id,
    });

    // ── Response ─────────────────────────────────────────────────────────
    const ledgerEntry = ledgerResult.rows[0];

    res.status(201).json({
      message: 'Payment processed successfully',
      payment: {
        id: paymentId,
        senderId,
        recipientId,
        amount: paymentAmount,
        currency: paymentCurrency,
        status: stripePaymentIntent ? 'completed' : 'failed',
        stripePaymentIntentId: stripePaymentIntent?.id || null,
        idempotencyKey: req.idempotencyKey || null,
        createdAt: ledgerEntry.created_at,
      },
    });
  } catch (err) {
    // ROLLBACK on any unhandled error
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Payment transaction failed, rolled back', {
      paymentId,
      error: err.message,
    });
    next(err);
  } finally {
    client.release();
  }
};

/**
 * GET /api/v1/payments/:id
 * Get a specific payment by ID.
 */
const getPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const result = await query(
      `SELECT * FROM ledger_entries 
       WHERE payment_id = $1 AND (sender_id = $2 OR recipient_id = $2)`,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: 'Not Found',
        message: 'Payment not found.',
      });
    }

    const entry = result.rows[0];

    res.json({
      payment: {
        id: entry.payment_id,
        senderId: entry.sender_id,
        recipientId: entry.recipient_id,
        amount: parseFloat(entry.amount),
        currency: entry.currency,
        type: entry.type,
        status: entry.status,
        stripePaymentIntentId: entry.stripe_payment_intent_id,
        description: entry.description,
        fraudScore: entry.fraud_score ? parseFloat(entry.fraud_score) : null,
        createdAt: entry.created_at,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/payments
 * List payment history for the authenticated user.
 */
const listPayments = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const offset = parseInt(req.query.offset, 10) || 0;

    const result = await query(
      `SELECT * FROM ledger_entries 
       WHERE sender_id = $1 OR recipient_id = $1
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    );

    const payments = result.rows.map((entry) => ({
      id: entry.payment_id,
      senderId: entry.sender_id,
      recipientId: entry.recipient_id,
      amount: parseFloat(entry.amount),
      currency: entry.currency,
      type: entry.type,
      status: entry.status,
      stripePaymentIntentId: entry.stripe_payment_intent_id,
      createdAt: entry.created_at,
    }));

    res.json({
      payments,
      pagination: {
        limit,
        offset,
        count: payments.length,
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { createPayment, getPayment, listPayments };
