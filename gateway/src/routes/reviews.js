const { Router } = require('express');
const { authenticate } = require('../middleware/auth');
const { rateLimiter } = require('../middleware/rateLimiter');
const { validId } = require('../utils/money');
const { query } = require('../config/database');
const { listReviews, verify } = require('../services/reviews');

const router = Router();
router.use(authenticate);
router.use(async (req, res, next) => {
  try {
    const { rowCount } = await query('SELECT 1 FROM payment_reviewers WHERE user_id=$1', [req.user.id]);
    if (!rowCount) return res.status(403).json({ error: 'Reviewer access required' });
    return next();
  } catch (err) {
    return next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const { after } = req.query;
    if (after !== undefined && !validId(after)) return res.status(400).json({ error: 'Invalid cursor' });
    const reviews = await listReviews(req.user.id, after);
    return res.json({ reviews, next: reviews.length === 50 ? reviews.at(-1).jobId : null });
  } catch (err) {
    return next(err);
  }
});

router.post('/:jobId/verify', rateLimiter({ keyPrefix: 'review', maxRequests: 20 }), async (req, res, next) => {
  const { jobId } = req.params;
  const { intentId, refundId } = req.body || {};
  const reference = intentId ?? refundId;
  if (!validId(jobId) || typeof reference !== 'string' || Object.keys(req.body).length !== 1 ||
      !(intentId ? /^pi_[a-zA-Z0-9_]{1,252}$/ : /^re_[a-zA-Z0-9_]{1,252}$/).test(reference)) {
    return res.status(400).json({ error: 'Supply a job and one test intent or refund ID' });
  }
  try {
    const result = await verify(req.user.id, jobId, reference);
    return res.status(result.code).json(result.body);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
