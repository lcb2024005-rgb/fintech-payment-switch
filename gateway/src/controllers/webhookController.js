// =============================================================================
// Webhook Controller
// =============================================================================
// Handles incoming Stripe webhook events with cryptographic signature
// verification. Maps Stripe transaction statuses to internal ledger entries.
// =============================================================================

const { constructWebhookEvent } = require('../services/paymentService');
const { query } = require('../config/database');
const logger = require('../utils/logger');

/**
 * POST /api/v1/webhooks/stripe
 * Stripe webhook receiver.
 *
 * IMPORTANT: This endpoint must receive the raw body (not parsed JSON)
 * for signature verification to work. The route uses express.raw().
 */
const handleStripe = async (req, res, next) => {
  const signature = req.headers['stripe-signature'];

  if (!signature) {
    return res.status(400).json({
      error: 'Bad Request',
      message: 'Missing stripe-signature header.',
    });
  }

  let event;

  try {
    // Verify webhook signature (HMAC)
    event = constructWebhookEvent(req.body, signature);
  } catch (err) {
    logger.warn('Stripe webhook signature verification failed', {
      error: err.message,
      ip: req.ip,
    });

    return res.status(400).json({
      error: 'Webhook Verification Failed',
      message: 'Could not verify webhook signature.',
    });
  }

  // Handle specific event types
  try {
    switch (event.type) {
      case 'payment_intent.succeeded': {
        const paymentIntent = event.data.object;
        const internalPaymentId = paymentIntent.metadata?.internal_payment_id;

        logger.info('Stripe: payment_intent.succeeded', {
          stripeId: paymentIntent.id,
          internalPaymentId,
          amount: paymentIntent.amount,
        });

        if (internalPaymentId) {
          await query(
            `UPDATE ledger_entries 
             SET status = 'completed', 
                 metadata = metadata || $1
             WHERE payment_id = $2 AND stripe_payment_intent_id = $3`,
            [
              JSON.stringify({
                stripe_status: 'succeeded',
                stripe_updated_at: new Date().toISOString(),
              }),
              internalPaymentId,
              paymentIntent.id,
            ]
          );
        }
        break;
      }

      case 'payment_intent.payment_failed': {
        const paymentIntent = event.data.object;
        const internalPaymentId = paymentIntent.metadata?.internal_payment_id;

        logger.warn('Stripe: payment_intent.payment_failed', {
          stripeId: paymentIntent.id,
          internalPaymentId,
          failureMessage: paymentIntent.last_payment_error?.message,
        });

        if (internalPaymentId) {
          await query(
            `UPDATE ledger_entries 
             SET status = 'failed',
                 metadata = metadata || $1
             WHERE payment_id = $2 AND stripe_payment_intent_id = $3`,
            [
              JSON.stringify({
                stripe_status: 'failed',
                stripe_failure_reason: paymentIntent.last_payment_error?.message || 'Unknown',
                stripe_updated_at: new Date().toISOString(),
              }),
              internalPaymentId,
              paymentIntent.id,
            ]
          );
        }
        break;
      }

      case 'charge.refunded': {
        const charge = event.data.object;
        logger.info('Stripe: charge.refunded', {
          chargeId: charge.id,
          amount: charge.amount_refunded,
        });
        // Future: Handle refund logic
        break;
      }

      default:
        logger.debug('Unhandled Stripe event type', { type: event.type });
    }

    // Always return 200 to acknowledge receipt
    res.status(200).json({ received: true });
  } catch (err) {
    logger.error('Error processing Stripe webhook', {
      eventType: event.type,
      error: err.message,
    });
    // Still return 200 to prevent Stripe from retrying
    res.status(200).json({ received: true });
  }
};

module.exports = { handleStripe };
