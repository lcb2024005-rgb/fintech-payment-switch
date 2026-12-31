const { query, transaction } = require('../config/database');
const { retrievePaymentIntent } = require('./paymentService');
const { recordIntent, validIntent } = require('./charge');
const { recordRefund, validRefund } = require('./refund');
const stripe = require('../config/stripe');
const { cents } = require('../utils/money');
const config = require('../config');
const { list, find, lock, pageSize } = require('./reviewQueries');

async function listReviews(userId, after) {
  const { rows } = await query(list, [userId, after]);
  const reviews = rows.slice(0,pageSize);
  return { reviews, next: rows.length>pageSize ? reviews.at(-1).jobId : null };
}

const missing = { code: 404, body: { error: 'Open review not found' } };

async function verify(userId, jobId, reference) {
  if (config.provider !== 'stripe-test') return { code: 409, body: { error: 'Stripe test mode required' } };
  const refund = reference.startsWith('re_');
  const args = [userId, jobId, refund ? 'refund' : 'charge'];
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
    const { rows: [payment] } = await db.query(lock, args);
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
