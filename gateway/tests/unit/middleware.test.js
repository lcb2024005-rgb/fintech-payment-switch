// =============================================================================
// Middleware Unit Tests
// =============================================================================

const { describe, test, expect, beforeEach, jest: jestGlobal } = require('@jest/globals');

// ── Mock Redis before requiring modules ──────────────────────────────────────
const mockRedis = {
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
  pipeline: jest.fn(),
  zadd: jest.fn(),
  zcard: jest.fn(),
  zremrangebyscore: jest.fn(),
  pexpire: jest.fn(),
};

jest.mock('../../src/config/redis', () => ({
  redis: mockRedis,
  healthCheck: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../src/config', () => ({
  rateLimit: { windowMs: 60000, maxRequests: 5 },
  env: 'test',
}));

// ── Test: IP Blocker Middleware ───────────────────────────────────────────────
describe('IP Blocker Middleware', () => {
  let ipBlocker;

  beforeEach(() => {
    jest.clearAllMocks();
    ({ ipBlocker } = require('../../src/middleware/ipBlocker'));
  });

  test('allows requests from non-blocked IPs', async () => {
    mockRedis.get.mockResolvedValue(null);

    const req = { ip: '192.168.1.100', path: '/api/v1/payments', method: 'POST' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await ipBlocker(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  test('blocks requests from blacklisted IPs with 403', async () => {
    mockRedis.get.mockResolvedValue('1');

    const req = { ip: '10.0.0.1', path: '/api/v1/payments', method: 'POST' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await ipBlocker(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Forbidden' })
    );
    expect(next).not.toHaveBeenCalled();
  });

  test('fails open when Redis is unavailable', async () => {
    mockRedis.get.mockRejectedValue(new Error('Redis connection refused'));

    const req = { ip: '10.0.0.1', path: '/', method: 'GET' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await ipBlocker(req, res, next);

    expect(next).toHaveBeenCalled();
  });

  test('normalizes IPv6-mapped IPv4 addresses', async () => {
    mockRedis.get.mockResolvedValue(null);

    const req = { ip: '::ffff:192.168.1.1', path: '/', method: 'GET' };
    const res = {};
    const next = jest.fn();

    await ipBlocker(req, res, next);

    expect(mockRedis.get).toHaveBeenCalledWith('block:ip:192.168.1.1');
  });
});

// ── Test: SQL Injection Guard ────────────────────────────────────────────────
describe('SQL Injection Guard', () => {
  let sqlInjectionGuard;

  beforeEach(() => {
    jest.clearAllMocks();
    ({ sqlInjectionGuard } = require('../../src/middleware/security'));
  });

  test('allows clean request bodies', () => {
    const req = {
      body: { email: 'alice@test.com', amount: 100 },
      query: {},
      params: {},
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    sqlInjectionGuard(req, res, next);

    expect(next).toHaveBeenCalled();
  });

  test('blocks UNION SELECT injection', () => {
    const req = {
      body: { name: "admin' UNION SELECT * FROM users--" },
      query: {},
      params: {},
      ip: '10.0.0.1',
      path: '/api/v1/auth/login',
      method: 'POST',
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    sqlInjectionGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
  });

  test('blocks DROP TABLE injection in query params', () => {
    const req = {
      body: {},
      query: { search: "'; DROP TABLE users;--" },
      params: {},
      ip: '10.0.0.1',
      path: '/api/v1/search',
      method: 'GET',
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    sqlInjectionGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
  });

  test('allows empty bodies', () => {
    const req = { body: {}, query: {}, params: {} };
    const res = {};
    const next = jest.fn();

    sqlInjectionGuard(req, res, next);

    expect(next).toHaveBeenCalled();
  });
});

// ── Test: Idempotency Middleware ──────────────────────────────────────────────
describe('Idempotency Middleware', () => {
  let idempotency;

  beforeEach(() => {
    jest.clearAllMocks();
    ({ idempotency } = require('../../src/middleware/idempotency'));
  });

  test('rejects requests without Idempotency-Key header', async () => {
    const req = { headers: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await idempotency(req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Missing Idempotency-Key' })
    );
  });

  test('returns cached response for duplicate key', async () => {
    const cachedResponse = JSON.stringify({
      statusCode: 201,
      body: { message: 'Payment processed', id: 'pay-123' },
    });
    mockRedis.get.mockResolvedValue(cachedResponse);

    const req = { headers: { 'idempotency-key': 'test-key-123' }, ip: '10.0.0.1' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await idempotency(req, res, next);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Payment processed' })
    );
    expect(next).not.toHaveBeenCalled();
  });

  test('returns 409 for duplicate in-flight request', async () => {
    mockRedis.get.mockResolvedValue(null); // No cached response
    mockRedis.set.mockResolvedValue(null); // Lock not acquired (SETNX failed)

    const req = { headers: { 'idempotency-key': 'inflight-key' }, ip: '10.0.0.1' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await idempotency(req, res, next);

    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('allows new request and attaches key to req', async () => {
    mockRedis.get.mockResolvedValue(null); // No cached response
    mockRedis.set.mockResolvedValue('OK'); // Lock acquired

    const req = { headers: { 'idempotency-key': 'new-key-456' }, ip: '10.0.0.1' };
    const originalJson = jest.fn();
    const res = {
      status: jest.fn().mockReturnThis(),
      json: originalJson,
      statusCode: 200,
    };
    const next = jest.fn();

    await idempotency(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(req.idempotencyKey).toBe('new-key-456');
  });
});
