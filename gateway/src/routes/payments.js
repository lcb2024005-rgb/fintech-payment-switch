// =============================================================================
// Payment Routes
// =============================================================================

const { Router } = require('express');
const { authenticate } = require('../middleware/auth');
const { idempotency } = require('../middleware/idempotency');
const { sqlInjectionGuard } = require('../middleware/security');
const paymentController = require('../controllers/paymentController');

const router = Router();

// All payment routes require authentication
router.use(authenticate);

// Create payment — requires idempotency key + SQL injection guard
router.post('/', idempotency, sqlInjectionGuard, paymentController.createPayment);

// Get specific payment
router.get('/:id', paymentController.getPayment);

// List payment history
router.get('/', paymentController.listPayments);

module.exports = router;
