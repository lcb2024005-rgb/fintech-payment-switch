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
  database: {
    url: 'postgresql://test:test@localhost:5432/test_db',
    poolSize: 5,
    idleTimeoutMs: 30000,
    connectionTimeoutMs: 5000,
  },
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
  let mockDbClient;

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset module cache so database mock is picked up fresh
    jest.resetModules();

    // Mock the database module for idempotency (Postgres-backed)
    mockDbClient = {
      query: jest.fn(),
      release: jest.fn(),
    };

    jest.mock('../../src/config/database', () => ({
      getClient: jest.fn().mockResolvedValue(mockDbClient),
      query: jest.fn(),
      pool: { on: jest.fn(), query: jest.fn() },
    }));

    jest.mock('../../src/utils/logger', () => ({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    }));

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

  test('returns cached response for completed duplicate key', async () => {
    mockDbClient.query.mockResolvedValueOnce({
      rows: [{
        key: 'test-key-123',
        payload_hash: require('crypto').createHash('sha256').update(JSON.stringify({ amount: 100 })).digest('hex'),
        status: 'completed',
        response_code: 201,
        response_body: { message: 'Payment processed', id: 'pay-123' },
      }],
    });

    const req = {
      headers: { 'idempotency-key': 'test-key-123' },
      body: { amount: 100 },
      ip: '10.0.0.1',
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await idempotency(req, res, next);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Payment processed' })
    );
    expect(next).not.toHaveBeenCalled();
    expect(mockDbClient.release).toHaveBeenCalled();
  });

  test('returns 409 for payload mismatch on same key', async () => {
    mockDbClient.query.mockResolvedValueOnce({
      rows: [{
        key: 'test-key-123',
        payload_hash: 'different-hash-value',
        status: 'completed',
        response_code: 201,
        response_body: {},
      }],
    });

    const req = {
      headers: { 'idempotency-key': 'test-key-123' },
      body: { amount: 999 },
      ip: '10.0.0.1',
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await idempotency(req, res, next);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(mockDbClient.release).toHaveBeenCalled();
  });

  test('allows new request and attaches key to req', async () => {
    // No existing key found
    mockDbClient.query
      .mockResolvedValueOnce({ rows: [] }) // SELECT returns empty
      .mockResolvedValueOnce({ rows: [] }); // INSERT succeeds

    const req = {
      headers: { 'idempotency-key': 'new-key-456' },
      body: { amount: 50 },
      ip: '10.0.0.1',
    };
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
    expect(mockDbClient.release).toHaveBeenCalled();
  });
});
