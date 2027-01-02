process.env.STRIPE_SECRET_KEY = 'sk_test_offline';
process.env.PAYMENT_PROVIDER = 'stripe-test';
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

const { createPayment, getPayment, listPayments } = require('../../src/controllers/paymentController');
const { createPaymentIntent } = require('../../src/services/paymentService');
const { query } = require('../../src/config/database');
const { inflight } = require('../../src/middleware/idempotency');

describe('Payment Controller', () => {
  let req, res, next;

  beforeEach(() => {
    jest.clearAllMocks();
    mockClient.query.mockReset();

    req = {
      user: { id: 'aaaa0000-0000-4000-b000-000000000001' },
      body: {
        recipientId: 'bbbb0000-0000-4000-b000-000000000002',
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
    function mockQueries(found = true, sufficient = true) {
      mockClient.query.mockImplementation(async sql => {
        if (sql.startsWith('INSERT INTO idempotency_keys')) return { rowCount: 1 };
        if (sql.startsWith('SELECT 1 FROM idempotency_keys')) return { rowCount: 0 };
        if (sql.includes('FOR UPDATE')) return { rows: found ? [{ currency: 'USD', recipient_currency: 'USD' }] : [] };
        if (sql.includes('AS sufficient')) return { rows: [{ sufficient }] };
        if (sql.includes('INSERT INTO ledger_entries')) return { rows: [{ created_at: new Date() }] };
        return { rows: [] };
      });
    }

    test.each([{recipientId: undefined}, {amount:0}, {amount:-1}, {amount:'2.005'},
      {amount:'1abc'}, {currency:'INR'}, {amount:0.49}, {description:42}])(
      'rejects invalid fields %j before taking a connection', async patch => {
        Object.assign(req.body,patch);
        await createPayment(req,res,next);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(mockClient.query).not.toHaveBeenCalled();
      });

    test('rejects case-insensitive self transfers', async () => {
      req.body.recipientId = req.user.id.toUpperCase();
      await createPayment(req,res,next);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    test.each([[false,true,404],[true,false,422]])('checks wallets found %s and funds %s', async (found, funds, code) => {
      mockQueries(found,funds);
      await createPayment(req,res,next);
      expect(res.status).toHaveBeenCalledWith(code);
      expect(mockClient.query).toHaveBeenLastCalledWith('ROLLBACK');
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    test('commits pending entry, outbox and response, without charging or posting', async () => {
      mockQueries();
      await createPayment(req,res,next);
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        payment: expect.objectContaining({ status:'pending', amount:100.5 }),
      }));
      const statements = mockClient.query.mock.calls.map(([sql])=>sql).join(' ');
      expect(statements).toMatch(/INSERT INTO ledger_entries.*INSERT INTO outbox_events.*UPDATE idempotency_keys.*COMMIT/s);
      expect(statements).not.toContain('UPDATE wallets');
      expect(createPaymentIntent).not.toHaveBeenCalled();
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    test('overlapping retries wait for COMMIT and a lost commit reply does not cache success or failure', async () => {
      mockQueries();
      const normal = mockClient.query.getMockImplementation();
      const committing = Promise.withResolvers();
      const reply = Promise.withResolvers();
      mockClient.query.mockImplementation((sql, ...args) => {
        if (sql !== 'COMMIT') return normal(sql, ...args);
        committing.resolve();
        return reply.promise;
      });
      const first = createPayment(req,res,next);
      await committing.promise;
      const follower = createPayment(req,res,next);
      expect(res.json).not.toHaveBeenCalled();
      expect((await inflight.get()).values[0].value).toBe(1);
      const error = new Error('Connection lost during COMMIT');
      reply.reject(error);
      await Promise.all([first,follower]);
      expect((await inflight.get()).values[0].value).toBe(0);
      expect(next.mock.calls).toEqual([[error],[error]]);
      expect(res.status).not.toHaveBeenCalled();
      expect(mockClient.release).toHaveBeenCalledTimes(1);
      mockQueries();
      await createPayment(req,res,next);
      expect(mockClient.release).toHaveBeenCalledTimes(2);
      expect(res.status).toHaveBeenCalledWith(201);
    });

    test('a disconnected caller does not prevent a matching caller receiving the committed response', async () => {
      mockQueries();
      const closed = { destroyed:true, status:jest.fn() };
      await Promise.all([createPayment(req,closed,next),createPayment(req,res,next)]);
      expect(closed.status).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(201);
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    test.each([false, true])('forwards the original failure and releases the client (rollback fails: %s)', async (rollbackFails) => {
      const original = new Error('DB connection lost');
      mockClient.query.mockRejectedValueOnce(original);
      // pg.query always returns a promise, including on the cleanup path.
      if (rollbackFails) {
        mockClient.query.mockRejectedValueOnce(new Error('Rollback unavailable'));
      } else {
        mockClient.query.mockResolvedValueOnce({ command: 'ROLLBACK' });
      }

      await createPayment(req, res, next);

      expect(mockClient.query.mock.calls).toEqual([['BEGIN'], ['ROLLBACK']]);
      expect(mockClient.release).toHaveBeenCalledTimes(1);
      if (rollbackFails) expect(mockClient.release).toHaveBeenCalledWith(expect.any(Error));
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toBe(original);
      expect(res.json).not.toHaveBeenCalled();
    });
  });

  describe('getPayment', () => {
    test('returns 404 for non-existent payment', async () => {
      req.params = { id: 'cccc0000-0000-4000-b000-000000000003' };
      query.mockResolvedValue({ rows: [] });

      await getPayment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('returns payment details for valid ID', async () => {
      req.params = { id: 'dddd0000-0000-4000-b000-000000000004' };
      query.mockResolvedValue({
        rows: [{
          payment_id: 'dddd0000-0000-4000-b000-000000000004',
          sender_id: 'aaaa0000-0000-4000-b000-000000000001',
          recipient_id: 'bbbb0000-0000-4000-b000-000000000002',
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
            id: 'dddd0000-0000-4000-b000-000000000004',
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
            sender_id: 'aaaa0000-0000-4000-b000-000000000001',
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
