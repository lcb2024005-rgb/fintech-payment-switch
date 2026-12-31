const { constructWebhookEvent } = require('../services/paymentService');
const { receiveCallback } = require('../services/charge');
const { validId } = require('../utils/money');
const config = require('../config');

async function handleStripe(req, res, next) {
  let event;
  if (config.provider !== 'stripe-test' || !req.headers['stripe-signature'] ||
      /placeholder|replace_with/i.test(config.stripe.webhookSecret)) {
    return res.status(400).json({ error: 'Stripe signature or configuration missing' });
  }
  try {
    event = constructWebhookEvent(req.body, req.headers['stripe-signature']);
  } catch {
    return res.status(400).json({ error: 'Webhook verification failed' });
  }
  try {
    const intent = event.data.object;
    const id = intent.metadata?.internal_payment_id;
    // A signed event can arrive before the create reply. The inbox cannot
    // authorize a transfer until a separate provider result binds the intent.
    if (event.livemode === false && validId(id) && ((event.type === 'payment_intent.succeeded' && intent.status === 'succeeded') ||
        (event.type === 'payment_intent.canceled' && intent.status === 'canceled'))) {
      await receiveCallback(id, intent, event.id);
    }
    return res.json({ received: true });
  } catch (err) {
    return next(err); // respond 5xx on database failure so Stripe can retry
  }
}

module.exports = { handleStripe };
