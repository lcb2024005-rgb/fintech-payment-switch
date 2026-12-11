// =============================================================================
// Stripe Payment Service
// =============================================================================
// Wraps Stripe SDK interactions for payment intent creation, retrieval,
// and webhook event construction.
// =============================================================================

const { cents } = require('../utils/money');
const stripe = require('../config/stripe');
const config = require('../config');
const logger = require('../utils/logger');

/**
 * Create a Stripe PaymentIntent for a simulated charge.
 *
 * @param {Object} params
 * @param {string} params.amount - Exact USD decimal from PostgreSQL
 * @param {string} params.currency - Three-letter currency code
 * @param {string} params.paymentId - Internal payment UUID for metadata
 * @param {string} [params.description] - Payment description
 * @returns {Promise<import('stripe').Stripe.PaymentIntent>}
 */
const createPaymentIntent = async ({ amount, currency, paymentId, description }) => {
  try {
    const paymentIntent = await stripe.paymentIntents.create({
      amount: cents(amount),
      currency: currency.toLowerCase(),
      description: description || `Payment ${paymentId}`,
      metadata: {
        internal_payment_id: paymentId,
      },
      // In test mode, automatically confirm the payment
      automatic_payment_methods: {
        enabled: true,
        allow_redirects: 'never',
      },
      confirm: true,
      payment_method: 'pm_card_visa', // Stripe test card token
    }, { idempotencyKey: 'payment:' + paymentId });

    logger.info('Stripe PaymentIntent created', {
      paymentIntentId: paymentIntent.id,
      internalPaymentId: paymentId,
      status: paymentIntent.status,
      amount: paymentIntent.amount,
    });

    return paymentIntent;
  } catch (err) {
    logger.error('Stripe PaymentIntent creation failed', {
      error: err.message,
      code: err.code,
      paymentId,
    });
    throw err;
  }
};

/**
 * Retrieve a Stripe PaymentIntent by ID.
 *
 * @param {string} paymentIntentId - Stripe PaymentIntent ID (pi_xxx)
 * @returns {Promise<import('stripe').Stripe.PaymentIntent>}
 */
const retrievePaymentIntent = async (paymentIntentId) => {
  try {
    return await stripe.paymentIntents.retrieve(paymentIntentId);
  } catch (err) {
    logger.error('Failed to retrieve PaymentIntent', {
      error: err.message,
      paymentIntentId,
    });
    throw err;
  }
};

/**
 * Construct and verify a Stripe webhook event from the raw body.
 *
 * @param {Buffer|string} rawBody - Raw request body
 * @param {string} signature - Stripe-Signature header value
 * @returns {import('stripe').Stripe.Event}
 */
const constructWebhookEvent = (rawBody, signature) => {
  try {
    return stripe.webhooks.constructEvent(
      rawBody,
      signature,
      config.stripe.webhookSecret
    );
  } catch (err) {
    logger.error('Stripe webhook signature verification failed', {
      error: err.message,
    });
    throw err;
  }
};

module.exports = {
  createPaymentIntent,
  retrievePaymentIntent,
  constructWebhookEvent,
};
