const { query, transaction } = require('../config/database');
const { retrievePaymentIntent } = require('./paymentService');
const { recordIntent, validIntent } = require('./charge');
const { recordRefund, validRefund } = require('./refund');
const stripe = require('../config/stripe');
const { cents } = require('../utils/money');
const config = require('../config');

// A failed outbox row is the case. No second queue can drift from the payment.
// Reviewers cannot act on either side of one of their own transfers.
const openCases = `
  FROM outbox_events e
  JOIN ledger_entries p ON e.payload->>'paymentId'=p.payment_id::text
  JOIN payment_reviewers r ON r.user_id=$1
  JOIN users u ON u.id=r.user_id AND u.is_active
  LEFT JOIN ledger_entries original ON original.payment_id=p.original_payment_id
  WHERE e.status='failed' AND p.status='approved'
    AND p.metadata->>'flow'='v2' AND p.metadata->>'provider'='stripe-test'
    AND ((e.event_type='charge' AND p.type='payment' AND p.stripe_payment_intent_id IS NULL AND p.fraud_score IS NOT NULL)
      OR (e.event_type='refund' AND p.type='refund' AND p.provider_refund_id IS NULL
        AND original.type='payment' AND original.status='settled'
        AND original.sender_id=p.recipient_id AND original.recipient_id=p.sender_id
        AND original.metadata->>'provider'='stripe-test'))
    AND r.user_id NOT IN (p.sender_id,p.recipient_id)`;

async function listReviews(userId, after) {
  const { rows } = await query(
    `SELECT e.id AS "jobId", e.event_type AS operation, p.payment_id AS "paymentId", p.amount, p.currency,
            p.original_payment_id AS "originalPaymentId",
            e.created_at AS "queuedAt", e.attempts,
            ARRAY(SELECT DISTINCT c.intent_id FROM provider_callbacks c
                  WHERE c.payment_id=p.payment_id ORDER BY c.intent_id LIMIT 5) AS "callbackReferences"
     ${openCases} AND ($2::uuid IS NULL OR e.id>$2) ORDER BY e.id LIMIT 50`, [userId, after]);
  return rows;
}

const missing = { code: 404, body: { error: 'Open review not found' } };

async function verify(userId, jobId, reference) {
  if (config.provider !== 'stripe-test') return { code: 409, body: { error: 'Stripe test mode required' } };
  const refund = reference.startsWith('re_');
  const args = [userId, jobId, refund ? 'refund' : 'charge'];
  const find = `SELECT p.payment_id, p.amount, original.stripe_payment_intent_id AS intent
                ${openCases} AND e.id=$2 AND e.event_type=$3`;
  if (!(await query(find, args)).rowCount) return missing;

  // Only a read against the provider, with no open transaction or pooled
  // connection. The request supplies a locator, never the outcome or amount.
  let intent;
  let unavailable = false;
  try {
    intent = refund ? await stripe.refunds.retrieve(reference) : await retrievePaymentIntent(reference);
  } catch {
    unavailable = true;
  }

  return transaction(async db => {
    // Revalidate authorization and payment status after the network round trip.
    const { rows: [payment] } = await db.query(find + ' FOR UPDATE OF p FOR SHARE OF r,u', args);
    if (!payment) return missing;
    const id = payment.payment_id;
    let outcome = unavailable ? 'unavailable' : 'mismatch';
    if (refund && validRefund(payment, intent) && intent.id === reference &&
        ['succeeded','failed','canceled'].includes(intent.status)) {
      outcome = await recordRefund(id, intent, db.query.bind(db));
    } else if (!refund && validIntent(id, intent) && intent.livemode === false && intent.id === reference &&
        intent.amount === cents(payment.amount) &&
        (intent.status === 'succeeded' || (intent.status === 'canceled' && intent.amount_received === 0))) {
      outcome = await recordIntent(id, intent, false, db.query.bind(db));
    }
    await db.query(
      `INSERT INTO review_attempts(job_id,payment_id,reviewer_id,intent_id,outcome)
       VALUES ($1,$2,$3,$4,$5)`, [jobId, id, userId, reference, outcome]);
    if (outcome === 'unavailable') return { code: 503, body: { error: 'Provider lookup unavailable' } };
    if (outcome === 'mismatch') return { code: 409, body: { error: 'No matching final provider outcome' } };
    return { code: 200, body: { paymentId: id, status: outcome === 'completed' ? 'settling' : outcome } };
  });
}

module.exports = { listReviews, verify };
