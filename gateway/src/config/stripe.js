// =============================================================================
// Stripe SDK Configuration
// =============================================================================
// Initializes the Stripe Node.js SDK with the test-mode secret key.
// =============================================================================

const Stripe = require('stripe');
const config = require('./index');

const stripe = new Stripe(config.stripe.secretKey, {
  apiVersion: '2024-12-18.acacia',
  maxNetworkRetries: 2,
  timeout: 30000,
});

module.exports = stripe;
