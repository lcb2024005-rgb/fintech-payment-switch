// =============================================================================
// Payment Routes
// =============================================================================

const { Router } = require('express');
const { authenticate } = require('../middleware/auth');
const { idempotency } = require('../middleware/idempotency');
const paymentController = require('../controllers/paymentController');

const router = Router();

// All payment routes require authentication
router.use(authenticate);

// Create payment — requires idempotency key. Every SQL statement is
// parameterized, so free-text descriptions such as "Invoice #42" are safe.
router.post('/', idempotency, paymentController.createPayment);
router.post('/:id/cancel', idempotency, paymentController.cancelPayment);
router.post('/:id/refunds', idempotency, require('../controllers/refundController').createRefund);
router.get('/:id/events', paymentController.getEvents);

// Get specific payment
router.get('/:id', paymentController.getPayment);

// List payment history
router.get('/', paymentController.listPayments);

module.exports = router;
