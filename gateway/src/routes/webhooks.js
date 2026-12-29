// =============================================================================
// Webhook Routes
// =============================================================================
// IMPORTANT: Stripe webhooks require the raw body (not parsed JSON) for
// signature verification. This route uses express.raw() instead of json().
// =============================================================================

const { Router } = require('express');
const express = require('express');
const webhookController = require('../controllers/webhookController');

const router = Router();

// Stripe webhook — raw body required for HMAC signature verification
router.post(
  '/stripe',
  express.raw({ type: 'application/json', limit: '256kb' }),
  webhookController.handleStripe
);

module.exports = router;
