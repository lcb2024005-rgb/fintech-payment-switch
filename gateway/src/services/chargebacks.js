const { randomUUID } = require('node:crypto');
const config = require('../config');
const stripe = require('../config/stripe');
const { transaction } = require('../config/database');
const { cents, decimal, available } = require('../utils/money');
const { carrier } = require('./tracing');

// An inquiry ("warning_*") has not moved any money yet.
const valid = d => Boolean(d && /^(dp|du)_\w+$/.test(d.id) && d.livemode === false && d.currency === 'usd' &&
  Number.isSafeInteger(d.amount) && d.amount > 0 && typeof d.payment_intent === 'string' &&
  typeof d.status === 'string' && !d.status.startsWith('warning'));

// Record the case and one job. Repeated notices only bring the next check forward.
async function openChargeback(dispute) {
  if (!valid(dispute)) return false;
  return transaction(async db => {
    const { rows: [payment] } = await db.query(
      `SELECT payment_id FROM ledger_entries WHERE stripe_payment_intent_id=$1 AND type='payment'
         AND metadata->>'flow'='v2' AND metadata->>'provider'='stripe-test' FOR UPDATE`, [dispute.payment_intent]);
    if (!payment) return false;
    const { rows: [known] } = await db.query('SELECT job_id FROM chargebacks WHERE id=$1', [dispute.id]);
    if (known) {
      await db.query("UPDATE outbox_events SET next_attempt_at=now() WHERE id=$1 AND status='pending'", [known.job_id]);
      return true;
    }
    const hold = randomUUID();
    const { rows: [job] } = await db.query(
      "INSERT INTO outbox_events(event_type,payload) VALUES ('refund',$1) RETURNING id",
      [JSON.stringify({ paymentId: hold, chargebackId: dispute.id, ...carrier() })]);
    const due = dispute.evidence_details?.due_by;
    await db.query(
      `INSERT INTO chargebacks(id,payment_id,hold_id,job_id,amount,reason,evidence_due)
       VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7))`,
      [dispute.id, payment.payment_id, hold, job.id, decimal(dispute.amount), dispute.reason || 'general', due ?? null]);
    return true;
  });
}

// Hold the disputed amount, then follow the issuer's decision. The notice only
// names a case. Its outcome always comes from a fresh read of the provider.
// Returns the seconds to wait before the next check, or nothing once closed.
async function processChargeback(id) {
  if (config.provider !== 'stripe-test') throw Error('Provider changed, reconcile before retrying');
  const dispute = await stripe.disputes.retrieve(id);
  return transaction(async db => {
    // The payment row comes before the wallets, as in every other refund path.
    const { rows: [payment] } = await db.query(
      `SELECT p.* FROM ledger_entries p JOIN chargebacks c USING(payment_id) WHERE c.id=$1 FOR UPDATE OF p`, [id]);
    const { rows: [item] } = await db.query('SELECT * FROM chargebacks WHERE id=$1 FOR UPDATE', [id]);
    if (!item || item.status !== 'open') return;
    if (dispute.id !== id || dispute.livemode !== false || dispute.currency !== 'usd' ||
        dispute.payment_intent !== payment.stripe_payment_intent_id || dispute.amount !== cents(item.amount)) {
      throw Error('Chargeback does not match the recorded case');
    }
    const close = status => db.query('UPDATE chargebacks SET status=$2,problem=NULL,closed_at=now() WHERE id=$1', [id, status]);
    const { rowCount } = await db.query('SELECT 1 FROM ledger_entries WHERE payment_id=$1', [item.hold_id]);
    let held = rowCount === 1;
    if (!held && dispute.status === 'won') return void await close('won');
    if (!held) {
      // The issuer can act before the ledger posts the original transfer.
      if (payment.status !== 'settled') return 30;
      const problem = await placeHold(db, payment, item);
      await db.query('UPDATE chargebacks SET problem=$2 WHERE id=$1', [id, problem]);
      if (problem) return 300;
      held = true;
    }
    if (!['won', 'lost'].includes(dispute.status)) return 3600;
    const lost = dispute.status === 'lost';
    await db.query('UPDATE ledger_entries SET status=$2,provider_refund_id=$3 WHERE payment_id=$1',
      [item.hold_id, lost ? 'completed' : 'failed', id]);
    if (lost) {
      await db.query("INSERT INTO outbox_events(event_type,payload) VALUES ('settlement',$1)",
        [JSON.stringify({ paymentId: item.hold_id, ...carrier() })]);
    }
    await close(dispute.status);
  });
}

async function placeHold(db, payment, item) {
  const wallets = await db.query(
    "SELECT user_id FROM wallets WHERE user_id IN ($1,$2) AND currency='USD' ORDER BY user_id FOR UPDATE",
    [payment.sender_id, payment.recipient_id]);
  if (wallets.rowCount !== 2) throw Error('Missing wallet');
  const { rows: [limit] } = await db.query(
    `SELECT $1::numeric <= $2::numeric - COALESCE((SELECT sum(amount) FROM ledger_entries
       WHERE original_payment_id=$3 AND type='refund' AND status<>'failed'),0) AS within`,
    [item.amount, payment.amount, payment.payment_id]);
  if (!limit.within) return 'exceeds_remaining';
  const { rows: [funds] } = await db.query(
    `SELECT (${available}) >= $2::numeric AS ok FROM wallets w WHERE user_id=$1`, [payment.recipient_id, item.amount]);
  if (!funds.ok) return 'insufficient_funds';
  await db.query(
    `INSERT INTO ledger_entries(payment_id,original_payment_id,sender_id,recipient_id,amount,
       currency,type,status,idempotency_key,description,metadata)
     VALUES ($1,$2,$3,$4,$5,'USD','refund','approved',$6,'Card chargeback',$7)`,
    [item.hold_id, payment.payment_id, payment.recipient_id, payment.sender_id, item.amount, 'v2:chargeback:' + item.id,
      JSON.stringify({ flow: 'v2', provider: config.provider, chargeback: item.id })]);
  return null;
}

module.exports = { openChargeback, processChargeback };
