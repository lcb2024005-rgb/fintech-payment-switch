const config = require('../config');
const { query, transaction } = require('../config/database');
const { createPaymentIntent, retrievePaymentIntent } = require('./paymentService');
const { cents } = require('../utils/money');
const { carrier } = require('./tracing');

function validIntent(id, intent) {
  return Boolean(intent?.id && intent.metadata?.internal_payment_id === id && !intent.livemode &&
    intent.currency === 'usd' && Number.isSafeInteger(intent.amount) &&
    (intent.status !== 'succeeded' || intent.amount_received === intent.amount) &&
    (intent.status !== 'canceled' || intent.amount_received === 0));
}

// Persist the provider outcome and its next event as one statement. Replayed
// callbacks cannot undo success or reopen a declined/blocked/settled payment.
async function recordIntent(id, intent, fromWebhook = false, execute = query) {
  if (!validIntent(id, intent)) throw Error('Invalid test PaymentIntent');
  const state = intent.status === 'succeeded' ? 'completed'
    : ['canceled', 'requires_payment_method'].includes(intent.status) ? 'failed' : 'processing';
  return saveOutcome(id, intent.id, state, intent.amount, fromWebhook, execute);
}

async function saveOutcome(id, reference, state, amount, fromWebhook, execute) {
  const result = await execute(
    `WITH updated AS (
       UPDATE ledger_entries SET stripe_payment_intent_id=$2::varchar, status=$3::varchar
       WHERE payment_id=$1 AND type='payment' AND metadata->>'flow'='v2'
         AND currency='USD' AND amount*100=$4 AND fraud_score IS NOT NULL AND metadata->>'provider'=$6
         AND ((status='approved' AND stripe_payment_intent_id IS NULL AND NOT $5::boolean)
           OR (status='processing' AND stripe_payment_intent_id=$2))
       RETURNING payment_id
     ), queued AS (
       INSERT INTO outbox_events(event_type,payload)
       SELECT 'settlement',jsonb_build_object('paymentId',payment_id) || $7::jsonb FROM updated
       WHERE $3::varchar='completed'
     ) SELECT * FROM updated`, [id, reference, state, amount, fromWebhook, config.provider, JSON.stringify(carrier())]);
  if (!result.rowCount && !fromWebhook) {
    const check = await execute('SELECT status FROM ledger_entries WHERE payment_id=$1', [id]);
    if (!['settled', 'completed', 'failed'].includes(check.rows[0]?.status)) {
      throw Error('Provider result did not match payment');
    }
  }
  return state;
}

// Both paths lock the payment first. Whichever transaction comes second sees
// either the binding or the earlier callback, even if the network reply is lost.
async function receiveCallback(id, intent, eventId) {
  if (!validIntent(id, intent) || intent.livemode !== false ||
      !['succeeded','canceled'].includes(intent.status) ||
      typeof eventId !== 'string' || !eventId.length || eventId.length > 255) return;
  await transaction(async db => {
    const payment = await db.query(
      `SELECT status FROM ledger_entries WHERE payment_id=$1 AND type='payment'
       AND metadata->>'flow'='v2' AND metadata->>'provider'='stripe-test'
       AND currency='USD' AND amount*100=$2 AND fraud_score IS NOT NULL
       AND (status='approved' OR (status='processing' AND stripe_payment_intent_id=$3))
       FOR UPDATE`, [id, intent.amount, intent.id]);
    if (!payment.rowCount) return;
    const outcome = intent.status === 'succeeded' ? 'completed' : 'failed';
    const inserted = await db.query(
      `INSERT INTO provider_callbacks(event_id,payment_id,intent_id,amount_cents,outcome)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (event_id) DO NOTHING`,
      [eventId, id, intent.id, intent.amount, outcome]);
    if (inserted.rowCount && payment.rows[0].status === 'processing') {
      await saveOutcome(id, intent.id, outcome, intent.amount, true, db.query.bind(db));
    }
  });
}

async function bindIntent(id, intent) {
  return transaction(async db => {
    const execute = db.query.bind(db);
    const state = await recordIntent(id, intent, false, execute);
    if (state !== 'processing') return state;
    const { rows } = await db.query(
      `SELECT DISTINCT outcome FROM provider_callbacks
       WHERE payment_id=$1 AND intent_id=$2 AND amount_cents=$3`, [id, intent.id, intent.amount]);
    // Conflicting receipts require a provider read. Never guess which came last.
    if (rows.length !== 1) return state;
    return saveOutcome(id, intent.id, rows[0].outcome, intent.amount, true, execute);
  });
}

async function charge(id, expired = false) {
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
  // The create window limits ambiguous POSTs. A GET against a bound reference
  // can safely recover a lost webhook even days later.
  if (expired && !p.stripe_payment_intent_id) return 'quarantine';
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
  const state = await bindIntent(id, intent);
  if (state === 'processing') throw Error('Awaiting final provider status');
}

module.exports = { charge, recordIntent, validIntent, receiveCallback };
