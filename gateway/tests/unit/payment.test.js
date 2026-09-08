// =============================================================================
// Payment Controller Unit Tests
// =============================================================================

const { describe, test, expect, beforeEach } = require('@jest/globals');

// ── Mock Dependencies ────────────────────────────────────────────────────────
const mockClient = {
  query: jest.fn(),
  release: jest.fn(),
};

jest.mock('../../src/config/database', () => ({
  getClient: jest.fn().mockResolvedValue(mockClient),
  query: jest.fn(),
}));

jest.mock('../../src/services/paymentService', () => ({
  createPaymentIntent: jest.fn(),
}));

jest.mock('../../src/services/fraudStream', () => ({
  publishTransaction: jest.fn().mockResolvedValue('stream-id-123'),
}));

jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('uuid', () => ({
  v4: jest.fn().mockReturnValue('mock-payment-uuid'),
}));

const { createPayment, getPayment, listPayments } = require('../../src/controllers/paymentController');
const { createPaymentIntent } = require('../../src/services/paymentService');
const { query } = require('../../src/config/database');
const { publishTransaction } = require('../../src/services/fraudStream');

describe('Payment Controller', () => {
  let req, res, next;

  beforeEach(() => {
    jest.clearAllMocks();

    req = {
      user: { id: 'sender-uuid' },
      body: {
        recipientId: 'recipient-uuid',
        amount: 100.50,
        currency: 'USD',
        description: 'Test payment',
      },
      ip: '192.168.1.1',
      idempotencyKey: 'idempotency-key-123',
      headers: { 'user-agent': 'test-agent' },
      connection: { remoteAddress: '192.168.1.1' },
    };

    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    next = jest.fn();
  });

  describe('createPayment', () => {
    test('rejects payment with missing recipientId', async () => {
      req.body.recipientId = undefined;

      await createPayment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Validation Error' })
      );
    });

    test('rejects payment with zero amount', async () => {
      req.body.amount = 0;

      await createPayment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    test('rejects negative amount', async () => {
      req.body.amount = -50;

      await createPayment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    test('rejects self-payment', async () => {
      req.body.recipientId = 'sender-uuid'; // Same as req.user.id

      await createPayment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('yourself') })
      );
    });

    test('rejects payment when sender wallet not found', async () => {
      mockClient.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [] }); // Sender wallet SELECT ... FOR UPDATE

      await createPayment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(404);
      // Verify ROLLBACK was called
      expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
    });

    test('rejects payment with insufficient balance', async () => {
      mockClient.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({
          rows: [{ id: 'wallet-1', balance: '50.00' }], // Insufficient
        });

      await createPayment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(422);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Insufficient Funds' })
      );
      expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
    });

    test('processes successful payment with atomic transaction', async () => {
      // Mock the full transaction flow
      mockClient.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({
          rows: [{ id: 'wallet-1', balance: '10000.00' }], // Sender wallet
        })
        .mockResolvedValueOnce({
          rows: [{ id: 'wallet-2', balance: '5000.00' }], // Recipient wallet
        })
        .mockResolvedValueOnce(undefined) // Deduct sender
        .mockResolvedValueOnce(undefined) // Credit recipient
        .mockResolvedValueOnce({
          rows: [{ // Ledger entry
            payment_id: 'mock-payment-uuid',
            created_at: new Date().toISOString(),
          }],
        })
        .mockResolvedValueOnce(undefined) // Update stripe ID
        .mockResolvedValueOnce(undefined); // COMMIT

      createPaymentIntent.mockResolvedValue({
        id: 'pi_test_123',
        status: 'succeeded',
        amount: 10050,
      });

      await createPayment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Payment processed successfully',
          payment: expect.objectContaining({
            id: 'mock-payment-uuid',
            amount: 100.50,
            status: 'completed',
            stripePaymentIntentId: 'pi_test_123',
          }),
        })
      );

      // Verify atomic transaction lifecycle
      expect(mockClient.query).toHaveBeenCalledWith('BEGIN');
      expect(mockClient.query).toHaveBeenCalledWith('COMMIT');

      // Verify outbox event was inserted (transactional outbox pattern)
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO outbox_events'),
        expect.arrayContaining(['fraud_check'])
      );

      // Verify client was released
      expect(mockClient.release).toHaveBeenCalled();
    });

    test('rolls back on unhandled error and releases client', async () => {
      mockClient.query.mockRejectedValueOnce(new Error('DB connection lost'));

      await createPayment(req, res, next);

      expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
      expect(mockClient.release).toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('getPayment', () => {
    test('returns 404 for non-existent payment', async () => {
      req.params = { id: 'nonexistent-uuid' };
      query.mockResolvedValue({ rows: [] });

      await getPayment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('returns payment details for valid ID', async () => {
      req.params = { id: 'valid-uuid' };
      query.mockResolvedValue({
        rows: [{
          payment_id: 'valid-uuid',
          sender_id: 'sender-uuid',
          recipient_id: 'recipient-uuid',
          amount: '250.00',
          currency: 'USD',
          type: 'payment',
          status: 'completed',
          stripe_payment_intent_id: 'pi_test_456',
          description: 'Test',
          fraud_score: '0.12',
          created_at: new Date().toISOString(),
        }],
      });

      await getPayment(req, res, next);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          payment: expect.objectContaining({
            id: 'valid-uuid',
            amount: 250.00,
            status: 'completed',
          }),
        })
      );
    });
  });

  describe('listPayments', () => {
    test('returns paginated payment list', async () => {
      req.query = { limit: '10', offset: '0' };
      query.mockResolvedValue({
        rows: [
          {
            payment_id: 'pay-1',
            sender_id: 'sender-uuid',
            recipient_id: 'r-1',
            amount: '100.00',
            currency: 'USD',
            type: 'payment',
            status: 'completed',
            stripe_payment_intent_id: 'pi_1',
            created_at: new Date().toISOString(),
          },
        ],
      });

      await listPayments(req, res, next);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          payments: expect.arrayContaining([
            expect.objectContaining({ id: 'pay-1' }),
          ]),
          pagination: expect.objectContaining({
            limit: 10,
            offset: 0,
            count: 1,
          }),
        })
      );
    });

    test('caps limit at 100', async () => {
      req.query = { limit: '500' };
      query.mockResolvedValue({ rows: [] });

      await listPayments(req, res, next);

      // The query should use limit=100, not 500
      expect(query).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining([100])
      );
    });
  });
});
