const { randomUUID } = require('node:crypto');
const config = require('../config');
const { query } = require('../config/database');
const { transact } = require('../middleware/idempotency');
const { validId, cents, decimal, available } = require('../utils/money');

function createPayment(req, res, next) {
  const { recipientId, amount, currency = 'USD', description } = req.body || {};
  const senderId = req.user.id;
  const units = cents(amount);
  if (!validId(recipientId) || senderId.toLowerCase() === recipientId.toLowerCase() ||
      units === null || units < 50 || typeof currency !== 'string' || currency.toUpperCase() !== 'USD' ||
      (description != null && (typeof description !== 'string' || description.length > 500 || description.includes('\0')))) {
    return res.status(400).json({ error: 'Invalid recipient, description or USD amount ($0.50–$999,999.99)' });
  }
  return transact(req, res, next, 'payment', async (client, key) => {
    if (config.provider === 'stripe-test' && /placeholder|replace_with/i.test(config.stripe.secretKey)) {
      return { status: 503, body: { error: 'Stripe test key is not configured' } };
    }
    const wallets = await client.query(
      `SELECT user_id, currency FROM wallets WHERE user_id IN ($1,$2)
       ORDER BY user_id FOR UPDATE`, [senderId, recipientId]);
    if (wallets.rowCount !== 2) return { status: 404, body: { error: 'Wallet not found' } };
    if (wallets.rows.some(w => w.currency !== 'USD')) {
      return { status: 422, body: { error: 'Currency mismatch' } };
    }
    const funds = await client.query(
      `SELECT (${available}) >= $2::numeric AS sufficient FROM wallets w WHERE w.user_id=$1`,
      [senderId, decimal(units)]);
    if (!funds.rows[0].sufficient) return { status: 422, body: { error: 'Insufficient Funds' } };

    const id = randomUUID();
    const ip = req.ip?.replace(/^::ffff:/, '') || null;
    const result = await client.query(
      `INSERT INTO ledger_entries
        (payment_id,sender_id,recipient_id,amount,currency,type,status,idempotency_key,description,ip_address,metadata)
       VALUES ($1,$2,$3,$4,'USD','payment','pending',$5,$6,$7,$8) RETURNING created_at`,
      [id, senderId, recipientId, decimal(units), key, description || null, ip,
        JSON.stringify({ flow: 'v2', provider: config.provider })]);
    await client.query(
      "INSERT INTO outbox_events(event_type,payload) VALUES ('fraud_check',$1)",
      [JSON.stringify({ paymentId: id })]);
    return { status: 201, body: {
      message: 'Payment accepted for review',
      payment: { id, senderId, recipientId, amount: units / 100, currency: 'USD',
        status: 'pending', provider: config.provider, stripePaymentIntentId: null, idempotencyKey: req.idempotencyKey,
        createdAt: result.rows[0].created_at },
    } };
  });
}

const getPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!validId(id)) return res.status(400).json({ error: 'Invalid payment ID' });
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
        originalPaymentId: entry.original_payment_id || undefined,
        senderId: entry.sender_id,
        recipientId: entry.recipient_id,
        amount: parseFloat(entry.amount),
        currency: entry.currency,
        type: entry.type,
        status: entry.metadata?.flow === 'v2' && entry.status === 'completed' ? 'settling' : entry.status,
        provider: entry.metadata?.provider,
        stripePaymentIntentId: entry.metadata?.provider === 'simulated' ? null : entry.stripe_payment_intent_id,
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
    for (const field of ['limit', 'offset']) {
      const value = req.query[field];
      if (value !== undefined && (typeof value !== 'string' || !/^\d{1,9}$/.test(value) ||
          (field === 'limit' && Number(value) === 0))) {
        return res.status(400).json({ error: 'Invalid pagination' });
      }
    }
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const offset = parseInt(req.query.offset, 10) || 0;

    const result = await query(
      `SELECT * FROM ledger_entries
       WHERE sender_id = $1 OR recipient_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    );

    const payments = result.rows.map((entry) => ({
      id: entry.payment_id,
      originalPaymentId: entry.original_payment_id || undefined,
      senderId: entry.sender_id,
      recipientId: entry.recipient_id,
      amount: parseFloat(entry.amount),
      currency: entry.currency,
      type: entry.type,
      status: entry.metadata?.flow === 'v2' && entry.status === 'completed' ? 'settling' : entry.status,
      provider: entry.metadata?.provider,
      stripePaymentIntentId: entry.metadata?.provider === 'simulated' ? null : entry.stripe_payment_intent_id,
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

function cancelPayment(req, res, next) {
  const id = req.params.id.toLowerCase();
  if (!validId(id)) return res.status(400).json({ error: 'Invalid payment ID' });
  return transact(req, res, next, 'cancel', async client => {
    const { rows: [payment] } = await client.query(
      `SELECT status FROM ledger_entries WHERE payment_id=$1 AND sender_id=$2
        AND type='payment' AND metadata->>'flow'='v2' FOR UPDATE`, [id, req.user.id]);
    if (!payment) return { status: 404, body: { error: 'Payment not found' } };
    if (payment.status !== 'pending') {
      return { status: 409, body: { error: 'Only pending payments can be canceled' } };
    }
    // The fraud worker updates only pending rows. Whichever writer wins the
    // lock determines whether a charge job can ever be created.
    await client.query("UPDATE ledger_entries SET status='canceled' WHERE payment_id=$1", [id]);
    return { status: 200, body: { payment: { id, status: 'canceled' } } };
  }, id);
}

async function getEvents(req, res, next) {
  const { id } = req.params;
  if (!validId(id)) return res.status(400).json({ error: 'Invalid payment ID' });
  try {
    const { rows } = await query(
      `SELECT CASE WHEN e.status='completed' THEN 'settling' ELSE e.status END AS status,
              e.recorded_at AS "recordedAt", e.snapshot
       FROM payment_events e JOIN ledger_entries p USING(payment_id)
       WHERE e.payment_id=$1 AND $2 IN (p.sender_id,p.recipient_id)
       ORDER BY e.sequence`, [id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Payment not found' });
    return res.json({ events: rows });
  } catch (err) {
    return next(err);
  }
}

module.exports = { createPayment, getPayment, listPayments, cancelPayment, getEvents };
