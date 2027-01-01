const { randomUUID } = require('node:crypto');
const { transact } = require('../middleware/idempotency');
const { carrier } = require('../services/tracing');
const { cents, decimal, available, validId } = require('../utils/money');
const config = require('../config');

const reject = (status, error) => ({ status, body: { error } });
const missing = () => reject(404, 'Payment not found');

// Serialize every decision on the original payment. Read earlier refunds in a
// subsequent statement so a waiter sees the previous transaction's reservation.
async function reserve(db, original, units, key, note, immediate = false) {
  if (original.metadata.provider !== config.provider) return reject(409, 'Payment provider has changed');
  const { rows: [remaining] } = await db.query(
    `SELECT s.amount - COALESCE((SELECT sum(amount) FROM ledger_entries
        WHERE original_payment_id=s.payment_id AND type='refund' AND status <> 'failed'),0) AS amount
     FROM settlements s WHERE payment_id=$1 AND sender_id=$2 AND recipient_id=$3
       AND amount=$4 AND currency='USD'`,
    [original.payment_id, original.sender_id, original.recipient_id, original.amount]);
  if (!remaining || !original.stripe_payment_intent_id) return reject(409, 'Missing settlement evidence');
  const left = cents(remaining.amount);
  if (!left || units > left) return reject(immediate ? 422 : 409, 'Refund exceeds the remaining payment');
  const amount = decimal(units ?? left);
  const sender = original.recipient_id;
  const recipient = original.sender_id;
  const wallets = await db.query(
    "SELECT user_id FROM wallets WHERE user_id IN ($1,$2) AND currency='USD' ORDER BY user_id FOR UPDATE",
    [sender, recipient]);
  if (wallets.rowCount !== 2) return reject(409, 'Missing wallet');
  const funds = await db.query(`SELECT (${available}) >= $2::numeric AS ok FROM wallets w WHERE user_id=$1`,
    [sender, amount]);
  if (!funds.rows[0].ok) return reject(422, 'Insufficient available funds for refund');
  const id = randomUUID();
  await db.query(
    `INSERT INTO ledger_entries(payment_id,original_payment_id,sender_id,recipient_id,amount,
       currency,type,status,idempotency_key,description,metadata)
     VALUES ($1,$2,$3,$4,$5,'USD','refund','approved',$6,$7,$8)`,
    [id, original.payment_id, sender, recipient, amount, key, note,
      JSON.stringify({ flow: 'v2', provider: config.provider })]);
  // Keep the amount-only simulator API synchronous through provider confirmation.
  // Only the ledger may post funds. No network call is made while holding locks.
  if (immediate && config.provider === 'simulated') {
    await require('../services/refund').processRefund(id, false, db.query.bind(db));
    return { id, originalPaymentId: original.payment_id, amount, currency: 'USD', status: 'settling' };
  }
  await db.query("INSERT INTO outbox_events(event_type,payload) VALUES ('refund',$1)",
    [JSON.stringify({ paymentId: id, ...carrier() })]);
  return { id, amount, status: 'approved' };
}

function change(operation) {
  return (req, res, next) => {
    const id = req.params.id.toLowerCase();
    const actor = req.user.id;
    const { amount, decision } = req.body || {};
    const immediate = operation === 'refund' && req.body?.reason === undefined;
    if (immediate && config.provider !== 'simulated') return res.status(409).json({ error: 'A provider refund needs a reason' });
    const reason = immediate ? 'Simulated wallet return' : req.body?.reason;
    const units = cents(amount);
    if (!validId(id) || typeof reason !== 'string' || !reason.trim() || reason.length > 500 ||
        reason.includes('\0') || (operation === 'refund' && !units) ||
        (operation === 'decision' && !['approved', 'rejected'].includes(decision)) ||
        Object.keys(req.body).some(k => k !== 'reason' && !(operation === 'refund' && k === 'amount') &&
          !(operation === 'decision' && k === 'decision'))) {
      return res.status(400).json({ error: 'Invalid payment ID, reason, amount or decision' });
    }
    const note = reason.trim();
    return transact(req, res, next, operation, async (db, key) => {
      const { rows: [entry] } = await db.query(
        `SELECT * FROM ledger_entries WHERE payment_id=$1 AND type IN ('payment','refund')
           AND metadata->>'flow'='v2' FOR UPDATE`, [id]);
      if (!entry) return missing();
      if (operation === 'refund' && actor !== entry.recipient_id) return missing();
      if (operation === 'dispute' && actor !== entry.sender_id) return missing();
      if (['review', 'decision'].includes(operation) && [entry.recipient_id, entry.sender_id].includes(actor)) {
        return reject(403, 'Another operator must review this payment');
      }
      const log = (action, refundId = null) => db.query(
        'INSERT INTO payment_activity(payment_id,actor_id,action,note,refund_id) VALUES ($1,$2,$3,$4,$5)',
        [id, actor, action, note, refundId]);
      if (operation === 'review') {
        if (!['failed','blocked'].includes(entry.status)) return reject(409, 'Only unsuccessful entries can be reviewed');
        const prior = await db.query("SELECT 1 FROM payment_activity WHERE payment_id=$1 AND action='reviewed'", [id]);
        if (prior.rowCount) return reject(409, 'This entry has already been reviewed');
        await log('reviewed');
        return { status: 200, body: { reviewed: true } };
      }
      if (entry.type !== 'payment' || entry.status !== 'settled') return reject(409, 'A settled payment is required');
      const { rows: [dispute] } = await db.query(
        'SELECT status FROM payment_disputes WHERE payment_id=$1 FOR UPDATE', [id]);
      if (operation === 'dispute') {
        if (dispute) return reject(409, 'This payment already has a dispute');
        const prior = await db.query(
          `SELECT COALESCE(sum(amount),0) >= $2::numeric AS full, bool_or(status <> 'settled') AS pending
           FROM ledger_entries WHERE original_payment_id=$1 AND status <> 'failed'`, [id, entry.amount]);
        if (prior.rows[0].pending || prior.rows[0].full) return reject(409, 'Refund in progress or already complete');
        await db.query('INSERT INTO payment_disputes(payment_id,opened_by,reason) VALUES ($1,$2,$3)', [id, actor, note]);
        await log('disputed');
        return { status: 201, body: { status: 'open', paymentId: id } };
      }
      if (operation === 'refund') {
        if (dispute?.status === 'open') return reject(409, 'An operator must resolve the open dispute');
        const refund = await reserve(db, entry, units, key, note, immediate);
        if (!refund.id) return refund;
        await log('refund', refund.id);
        return { status: immediate ? 201 : 202, body: { refund } };
      }
      if (dispute?.status !== 'open') return reject(409, 'No open dispute');
      let refund;
      if (decision === 'approved') {
        refund = await reserve(db, entry, null, key, 'Dispute refund');
        if (!refund.id) return refund;
      }
      await db.query(
        `UPDATE payment_disputes SET status=$2,decided_by=$3,decided_at=now(),decision_note=$4,refund_id=$5
         WHERE payment_id=$1`, [id, decision, actor, note, refund?.id]);
      await log(decision, refund?.id);
      return { status: 200, body: { status: decision, paymentId: id, refund } };
    }, id);
  };
}

module.exports = { refund: change('refund'), dispute: change('dispute'),
  review: change('review'), decide: change('decision') };
