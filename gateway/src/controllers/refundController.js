const { randomUUID } = require('node:crypto');
const config = require('../config');
const { transact } = require('../middleware/idempotency');
const { validId, cents, decimal, available } = require('../utils/money');

// Wallet-only compensation. A Stripe payment requires an external refund
// lifecycle and cannot be reversed by this simulated flow.
function createRefund(req, res, next) {
  const original = req.params.id.toLowerCase();
  const units = cents(req.body?.amount);
  if (!validId(original) || !units || Object.keys(req.body).some(field => field !== 'amount')) {
    return res.status(400).json({ error: 'Supply a payment ID and a positive USD amount only' });
  }
  if (config.provider !== 'simulated') return res.status(409).json({ error: 'Simulated payments only' });

  return transact(req, res, next, 'refund', async (client, key) => {
    const { rows: [payment] } = await client.query(
      `SELECT p.sender_id,p.recipient_id,p.status,p.metadata FROM ledger_entries p
       WHERE p.payment_id=$1 AND p.recipient_id=$2 AND p.type='payment' AND p.metadata->>'flow'='v2'
       FOR NO KEY UPDATE`, [original, req.user.id]);
    if (!payment) return { status: 404, body: { error: 'Payment not found' } };
    if (payment.status !== 'settled' || payment.metadata.provider !== 'simulated') {
      return { status: 409, body: { error: 'Only settled simulated payments can be refunded' } };
    }

    // Serialize with other debits, then take a new READ COMMITTED snapshot
    // for both limits. The parent lock serializes independent partial refunds.
    const sender = payment.recipient_id;
    const recipient = payment.sender_id;
    const wallets = await client.query(
      `SELECT user_id FROM wallets WHERE user_id IN ($1,$2) AND currency='USD'
       ORDER BY user_id FOR UPDATE`, [sender, recipient]);
    if (wallets.rowCount !== 2) return { status: 409, body: { error: 'Missing USD wallet' } };
    const amount = decimal(units);
    const { rows: [limits] } = await client.query(
      `SELECT (${available}) >= $3::numeric AS funded,
        s.amount - COALESCE((SELECT sum(amount) FROM ledger_entries WHERE original_payment_id=$1),0)
          >= $3::numeric AS refundable
       FROM wallets w CROSS JOIN settlements s WHERE s.payment_id=$1 AND w.user_id=$2`,
      [original, sender, amount]);
    if (!limits?.refundable) return { status: 422, body: { error: 'Refund exceeds remaining payment' } };
    if (!limits.funded) return { status: 422, body: { error: 'Insufficient available funds' } };

    const id = randomUUID();
    await client.query(
      `INSERT INTO ledger_entries(payment_id,original_payment_id,sender_id,recipient_id,amount,
         currency,type,status,idempotency_key,metadata)
       VALUES ($1,$2,$3,$4,$5,'USD','refund','completed',$6,'{"flow":"v2","provider":"simulated"}')`,
      [id, original, sender, recipient, amount, key]);
    await client.query("INSERT INTO outbox_events(event_type,payload) VALUES ('settlement',$1)",
      [JSON.stringify({ paymentId: id })]);
    return { status: 201, body: { refund: {
      id, originalPaymentId: original, amount, currency: 'USD', status: 'settling',
    } } };
  }, original);
}

module.exports = { createRefund };
