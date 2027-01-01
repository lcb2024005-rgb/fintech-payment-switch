process.env.STRIPE_SECRET_KEY = 'sk_test_offline';
process.env.PAYMENT_PROVIDER = 'stripe-test';
// =============================================================================
// Payment Route Tests
// =============================================================================
// Exercises the real payment router so middleware ordering is covered.
// Authentication and the controller are stubbed; validation stays real.
// =============================================================================

const express = require('express');
const request = require('supertest');

jest.mock('../../src/middleware/auth', () => ({
  authenticate: (req, res, next) => {
    req.user = { id: 'aaaa0000-0000-4000-b000-000000000001' };
    next();
  },
}));

jest.mock('../../src/controllers/paymentController', () => ({
  createPayment: (req, res) => res.status(201).json({ accepted: req.body.description }),
  getPayment: (req, res) => res.json({}),
  getEvents: (req, res) => res.json({}),
  cancelPayment: (req, res) => res.json({}),
  listPayments: (req, res) => res.json({}),
}));

const paymentRoutes = require('../../src/routes/payments');

const app = express();
app.use(express.json());
app.use('/api/v1/payments', paymentRoutes);

describe('POST /api/v1/payments', () => {
  test.each([
    'Invoice #42',
    'Rent -- March',
    'Select items from the store',
    "Bob's share of dinner",
  ])('accepts ordinary description %p', async (description) => {
    const res = await request(app)
      .post('/api/v1/payments')
      .set('Idempotency-Key', 'route-test-key')
      .send({ recipientId: 'bbbb0000-0000-4000-b000-000000000002', amount: '10.00', description });

    expect(res.status).toBe(201);
    expect(res.body.accepted).toBe(description);
  });

  test('still requires an idempotency key', async () => {
    const res = await request(app)
      .post('/api/v1/payments')
      .send({ recipientId: 'bbbb0000-0000-4000-b000-000000000002', amount: '10.00' });

    expect(res.status).toBe(400);
  });
});
