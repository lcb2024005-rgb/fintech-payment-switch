const { Router } = require('express');
const { authenticate } = require('../middleware/auth');
const { idempotency } = require('../middleware/idempotency');
const cases = require('../controllers/caseController');
const { query } = require('../config/database');
const { snapshot, overdue } = require('../services/operations');
const { reconcile } = require('../services/reconcile');

const router = Router();
router.use(authenticate, (req, res, next) => {
  if (req.user.is_operator !== true) return res.status(403).json({ error: 'Operator access required' });
  next();
});

router.get('/summary', async (req, res, next) => {
  try {
    const [health, { rows: [counts] }] = await Promise.all([
      snapshot(),
      query(`SELECT
        (SELECT count(*)::int FROM payment_disputes WHERE status='open') AS disputes,
        count(*) FILTER (WHERE status='blocked')::int AS blocked,
        count(*) FILTER (WHERE status='failed')::int AS failed
        FROM ledger_entries e WHERE status IN ('blocked','failed') AND metadata->>'flow'='v2'
        AND NOT EXISTS (SELECT 1 FROM payment_activity a WHERE a.payment_id=e.payment_id AND action='reviewed')`)
    ]);
    res.json({ health, counts: { ...counts, stalled: health.stalled } });
  } catch (err) { next(err); }
});

router.get('/cases', async (req, res, next) => {
  const { queue = 'disputes', offset = '0' } = req.query;
  if (!['disputes','failed','blocked','stalled','activity'].includes(queue) ||
      typeof offset !== 'string' || !/^\d{1,8}$/.test(offset)) {
    return res.status(400).json({ error: 'Invalid queue or offset' });
  }
  try {
    if (queue === 'activity') {
      const { rows } = await query(
        `SELECT a.payment_id AS id, a.created_at AS "createdAt",a.actor_id AS actor,
          a.action,a.note,a.refund_id AS "refundId",e.amount FROM payment_activity a
         JOIN ledger_entries e ON e.payment_id=coalesce(a.refund_id,a.payment_id)
         ORDER BY a.id DESC LIMIT 21 OFFSET $1`, [offset]);
      return res.json({ cases: rows });
    }
    const { rows } = await query(
      `SELECT e.payment_id AS id, e.type, e.status, e.sender_id AS "senderId", e.recipient_id AS "recipientId",
        e.amount,e.fraud_score AS score,e.original_payment_id AS "originalPaymentId",
        e.metadata->>'provider' AS provider, e.metadata->>'blockReason' AS "blockReason", coalesce(d.opened_at,e.created_at) AS "createdAt",
        d.reason, e.amount - coalesce((SELECT sum(amount) FROM ledger_entries r
          WHERE r.original_payment_id=e.payment_id AND r.status<>'failed'),0) AS remaining
       FROM ledger_entries e
       LEFT JOIN payment_disputes d ON d.payment_id=e.payment_id AND d.status='open'
       WHERE e.metadata->>'flow'='v2' AND (
         ($1='disputes' AND d.payment_id IS NOT NULL)
         OR ($1='stalled' AND e.payment_id IN (SELECT payment_id FROM ledger_entries WHERE ${overdue}))
         OR ($1 IN ('blocked','failed') AND e.status=$1 AND NOT EXISTS
           (SELECT 1 FROM payment_activity a WHERE a.payment_id=e.payment_id AND action='reviewed')))
       ORDER BY coalesce(d.opened_at,e.created_at),e.id LIMIT 21 OFFSET $2`, [queue, offset]);
    res.json({ cases: rows });
  } catch (err) { next(err); }
});

router.get('/reconciliation', async (req, res, next) => {
  try {
    const issues = await reconcile({ query });
    res.json({ issues, count: Number(issues[0]?.issue_count || 0), checkedAt: new Date() });
  } catch (err) { next(err); }
});

router.post('/payments/:id/review', idempotency, cases.review);
router.post('/payments/:id/decision', idempotency, cases.decide);
module.exports = router;
