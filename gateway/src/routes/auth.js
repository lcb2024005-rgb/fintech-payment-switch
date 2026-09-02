// =============================================================================
// Auth Routes
// =============================================================================

const { Router } = require('express');
const { rateLimiter } = require('../middleware/rateLimiter');
const authController = require('../controllers/authController');

const router = Router();

// Rate limit auth endpoints to 5 requests per minute per IP
const authRateLimiter = rateLimiter({
  windowMs: 60000,
  maxRequests: 5,
  keyPrefix: 'ratelimit:auth',
});

router.post('/register', authRateLimiter, authController.register);
router.post('/login', authRateLimiter, authController.login);
router.post('/refresh', authController.refresh);

module.exports = router;
