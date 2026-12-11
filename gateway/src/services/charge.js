const config = require('../config');
const { query } = require('../config/database');
const { createPaymentIntent, retrievePaymentIntent } = require('./paymentService');
const { cents } = require('../utils/money');

// Persist the provider outcome and its next event as one statement. Replayed
// callbacks cannot undo success or reopen a declined/blocked/settled payment.
async function recordIntent(id, intent, fromWebhook = false) {
  if (!intent?.id || intent.metadata?.internal_payment_id !== id || intent.livemode ||
      intent.currency !== 'usd' || !Number.isSafeInteger(intent.amount) ||
      (intent.status === 'succeeded' && intent.amount_received !== intent.amount)) {
    throw Error('Invalid test PaymentIntent');
  }
  const state = intent.status === 'succeeded' ? 'completed'
    : ['canceled', 'requires_payment_method'].includes(intent.status) ? 'failed' : 'processing';
  const result = await query(
    `WITH updated AS (
       UPDATE ledger_entries SET stripe_payment_intent_id=$2::varchar, status=$3::varchar
       WHERE payment_id=$1 AND type='payment' AND metadata->>'flow'='v2'
         AND currency='USD' AND amount*100=$4 AND fraud_score IS NOT NULL
         AND ((status='approved' AND stripe_payment_intent_id IS NULL AND NOT $5::boolean)
           OR (status='processing' AND stripe_payment_intent_id=$2))
       RETURNING payment_id
     ), queued AS (
       INSERT INTO outbox_events(event_type,payload)
       SELECT 'settlement',jsonb_build_object('paymentId',payment_id) FROM updated
       WHERE $3::varchar='completed'
     ) SELECT * FROM updated`, [id, intent.id, state, intent.amount, fromWebhook]);
  if (!result.rowCount && !fromWebhook) {
    const check = await query('SELECT status FROM ledger_entries WHERE payment_id=$1', [id]);
    if (!['settled', 'completed', 'failed'].includes(check.rows[0]?.status)) {
      throw Error('Provider result did not match payment');
    }
  }
  return state;
}

async function charge(id) {
  const { rows: [p] } = await query(
    `SELECT * FROM ledger_entries WHERE payment_id=$1 AND type='payment'
       AND metadata->>'flow'='v2' AND status IN ('approved','processing') AND fraud_score IS NOT NULL`, [id]);
  if (!p) return;
  if (p.metadata.provider !== config.provider) throw Error('Provider changed, reconcile before retrying');
  if (config.provider === 'simulated') {
    const amount = cents(p.amount);
    await recordIntent(id, { id: 'sim_' + id, amount, amount_received: amount,
      metadata: { internal_payment_id: id }, currency: 'usd', status: 'succeeded' });
    return;
  }
  let intent;
  try {
    intent = p.stripe_payment_intent_id
      ? await retrievePaymentIntent(p.stripe_payment_intent_id)
      : await createPaymentIntent({ paymentId: id, amount: p.amount, currency: p.currency, description: p.description });
  } catch (err) {
    // A timeout is ambiguous. Only a confirmed decline can release the reservation.
    if (err.type !== 'StripeCardError' || !err.payment_intent) throw err;
    intent = err.payment_intent;
  }
  if (intent.amount !== cents(p.amount)) throw Error('Provider amount mismatch');
  const state = await recordIntent(id, intent);
  if (state === 'processing') throw Error('Awaiting final provider status');
}

module.exports = { charge, recordIntent };
