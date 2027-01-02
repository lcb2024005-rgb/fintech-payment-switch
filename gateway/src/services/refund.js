const { query } = require('../config/database');
const config = require('../config');
const stripe = require('../config/stripe');
const { cents } = require('../utils/money');
const { carrier } = require('./tracing');

// A definite decline releases the reservation. A timeout, mismatched response
// or unknown status must leave it in place until the provider is reconciled.
async function processRefund(id, expired = false, execute = query) {
  const { rows: [r] } = await execute(
    `SELECT r.*, p.stripe_payment_intent_id AS intent FROM ledger_entries r
     JOIN ledger_entries p ON p.payment_id=r.original_payment_id
     WHERE r.payment_id=$1 AND r.type='refund' AND r.status IN ('approved','processing')
       AND r.metadata->>'flow'='v2' AND r.metadata->>'chargeback' IS NULL AND p.type='payment' AND p.status='settled'
       AND r.sender_id=p.recipient_id AND r.recipient_id=p.sender_id AND r.amount<=p.amount
       AND p.metadata->>'provider'=r.metadata->>'provider'`, [id]);
  if (!r) return;
  if (config.provider !== r.metadata.provider || !r.intent) throw Error('Missing original provider');
  const params = { payment_intent: r.intent, amount: cents(r.amount), metadata: { refundId: id } };
  let result;
  if (config.provider === 'simulated') {
    result = { ...params, currency: 'usd', id: 'sim_refund_' + id, status: 'succeeded', livemode: false };
  } else if (r.provider_refund_id) {
    result = await stripe.refunds.retrieve(r.provider_refund_id);
  } else if (expired) {
    return 'quarantine';
  } else {
    result = await stripe.refunds.create(params, { idempotencyKey: 'refund:' + id });
  }
  // Stripe's Refund resource need not include a livemode field. The gateway
  // only accepts sandbox credentials and binds each reply to its original intent.
  if (!validRefund(r, result)) throw Error('Provider refund mismatch');
  const status = await recordRefund(id, result, execute);
  if (status === 'processing') throw Error('Awaiting refund confirmation');
}

function validRefund(r, result) {
  return Boolean(r.intent && result?.id && !result.livemode && result.currency === 'usd' &&
    result.amount === cents(r.amount) && result.payment_intent === r.intent &&
    result.metadata?.refundId === r.payment_id && (!r.provider_refund_id || result.id === r.provider_refund_id));
}

async function recordRefund(id, result, execute) {
  const status = result.status === 'succeeded' ? 'completed' :
    ['failed', 'canceled'].includes(result.status) ? 'failed' : 'processing';
  await execute(
    `WITH changed AS (
       UPDATE ledger_entries SET status=$3::varchar,provider_refund_id=$2
       WHERE payment_id=$1 AND type='refund' AND status IN ('approved','processing')
         AND (provider_refund_id IS NULL OR provider_refund_id=$2)
       RETURNING payment_id
     ), reopened AS (
       UPDATE payment_disputes SET status='open',decided_by=NULL,decided_at=NULL,decision_note=NULL,refund_id=NULL
       FROM changed WHERE refund_id=changed.payment_id AND $3='failed'
     ) INSERT INTO outbox_events(event_type,payload)
       SELECT 'settlement',jsonb_build_object('paymentId',payment_id) || $4::jsonb FROM changed WHERE $3='completed'`,
    [id, result.id, status, JSON.stringify(carrier())]);
  return status;
}
module.exports = { processRefund, validRefund, recordRefund };
