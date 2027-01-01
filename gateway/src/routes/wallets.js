// =============================================================================
// Wallet Routes
// =============================================================================

const { Router } = require('express');
const { authenticate } = require('../middleware/auth');
const { idempotency } = require('../middleware/idempotency');
const walletController = require('../controllers/walletController');

const router = Router();

// All wallet routes require authentication
router.use(authenticate);

router.get('/me/cash-flow', walletController.cashFlow);

// Get wallet balance
router.get('/:id', walletController.getBalance);
router.get('/:id/statement', walletController.getStatement);

// Top up wallet — requires idempotency key
router.post('/:id/topup', idempotency, walletController.topUp);

module.exports = router;
