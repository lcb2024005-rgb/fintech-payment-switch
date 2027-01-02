const stripe = require('../config/stripe');
const config = require('../config');
const { query } = require('../config/database');
const { cents, validId } = require('../utils/money');
const { openChargeback } = require('./chargebacks');

const posted = ['completed', 'settled'];
const OPEN_GRACE = 3600; // Workers and webhooks may still be finishing recent work.

// Saving the same difference twice keeps the first record and its resolution.
async function report(kind, reference, paymentId = null) {
  await query(
    `INSERT INTO provider_exceptions(kind,reference,payment_id) VALUES ($1,$2,$3)
     ON CONFLICT (kind,reference) DO NOTHING`, [kind, reference, paymentId]);
  return { kind, reference, paymentId };
}

const entry = async (id, type) => (await query(
  `SELECT payment_id,status,amount,stripe_payment_intent_id AS intent,provider_refund_id AS refund
   FROM ledger_entries WHERE payment_id=$1 AND type=$2 AND metadata->>'provider'='stripe-test'`, [id, type])).rows[0];

async function checkIntent(intent, now) {
  const id = intent.metadata?.internal_payment_id;
  // A shared test account can hold charges that this switch did not create.
  if (!validId(id) || intent.status !== 'succeeded') return;
  const row = await entry(id, 'payment');
  if (!row) return report('unknown_payment', intent.id);
  if (row.intent && row.intent !== intent.id) return report('duplicate_charge', intent.id, id);
  if (intent.currency !== 'usd' || intent.amount_received !== cents(row.amount)) return report('amount_mismatch', intent.id, id);
  if (posted.includes(row.status)) return;
  if (['failed', 'blocked', 'canceled'].includes(row.status)) return report('charged_but_not_paid', intent.id, id);
  if (now - intent.created > OPEN_GRACE) return report('not_recorded', intent.id, id);
}

async function checkRefund(refund, now) {
  const id = refund.metadata?.refundId;
  if (!validId(id)) return;
  const row = await entry(id, 'refund');
  if (!row) return report('unknown_payment', refund.id);
  if (row.refund && row.refund !== refund.id) return report('duplicate_charge', refund.id, id);
  if (refund.currency !== 'usd' || refund.amount !== cents(row.amount)) return report('amount_mismatch', refund.id, id);
  const final = ['failed', 'canceled'].includes(refund.status);
  if (final && posted.includes(row.status)) return report('refund_failed_after_posting', refund.id, id);
  if (refund.status === 'succeeded' && !posted.includes(row.status) &&
      (row.status === 'failed' || now - refund.created > OPEN_GRACE)) return report('not_recorded', refund.id, id);
}

// Compare both directions. Listing the provider alone cannot reveal a transfer
// that this ledger posted without a matching charge.
async function reconcileProvider({ from, to = new Date() }) {
  if (config.provider !== 'stripe-test') throw Error('Provider reconciliation needs Stripe test mode');
  const now = Date.now() / 1000;
  const created = { gte: Math.floor(from / 1000), lt: Math.floor(to / 1000) };
  const findings = [], seen = new Set();
  const checked = { charges: 0, refunds: 0, chargebacks: 0, postings: 0 };
  const keep = finding => { if (finding) findings.push(finding); };
  for await (const intent of stripe.paymentIntents.list({ created, limit: 100 })) {
    checked.charges++;
    if (intent.status === 'succeeded') seen.add(intent.id);
    keep(await checkIntent(intent, now));
  }
  for await (const refund of stripe.refunds.list({ created, limit: 100 })) {
    checked.refunds++;
    if (refund.status === 'succeeded') seen.add(refund.id);
    keep(await checkRefund(refund, now));
  }
  // Opening a case twice is harmless, so this also recovers a lost webhook.
  for await (const dispute of stripe.disputes.list({ created, limit: 100 })) {
    checked.chargebacks++;
    await openChargeback(dispute);
  }
  const { rows } = await query(
    `SELECT payment_id,type,CASE WHEN type='payment' THEN stripe_payment_intent_id ELSE provider_refund_id END AS reference
     FROM ledger_entries WHERE type IN ('payment','refund') AND status IN ('completed','settled')
       AND metadata->>'provider'='stripe-test' AND metadata->>'chargeback' IS NULL
       AND created_at>=$1 AND created_at<$2`, [from, to]);
  for (const row of rows) {
    checked.postings++;
    if (seen.has(row.reference)) continue;
    // A retry can reach the provider outside the window. Ask about this one directly.
    const source = row.type === 'payment' ? stripe.paymentIntents : stripe.refunds;
    const found = await source.retrieve(row.reference).catch(err => {
      if (err.code === 'resource_missing') return null;
      throw err;
    });
    if (found?.status === 'succeeded') continue;
    if (row.type === 'refund' && ['failed', 'canceled'].includes(found?.status)) {
      if (!findings.some(item => item.reference === row.reference)) {
        keep(await report('refund_failed_after_posting', row.reference, row.payment_id));
      }
    } else keep(await report('missing_at_provider', row.reference, row.payment_id));
  }
  return { checked, findings };
}

// A bank can return a refund days after the provider first reported success.
async function receiveRefund(refund) {
  if (/^re_\w+$/.test(refund?.id) && ['failed', 'canceled'].includes(refund.status)) {
    await checkRefund(refund, Date.now() / 1000);
  }
}

module.exports = { reconcileProvider, receiveRefund };
