// =============================================================================
// Auth Routes
// =============================================================================

const { Router } = require('express');
const { rateLimiter } = require('../middleware/rateLimiter');
const authController = require('../controllers/authController');

const router = Router();

// Rate limit auth endpoints to 5 requests per minute per IP
const authRateLimiter = rateLimiter({
  keyPrefix: 'ratelimit:auth',
});

router.post('/register', authRateLimiter, authController.register);
router.post('/login', authRateLimiter, authController.login);
router.post('/refresh', rateLimiter({ keyPrefix: 'ratelimit:refresh', maxRequests: 30 }), authController.refresh);
router.post('/logout', rateLimiter({ keyPrefix: 'ratelimit:logout', maxRequests: 30 }), authController.logout);

module.exports = router;
