// =============================================================================
// Health & Metrics Routes
// =============================================================================

const { Router } = require('express');
const config = require('../config');
const { healthCheck: dbHealthCheck, query } = require('../config/database');
const { healthCheck: redisHealthCheck } = require('../config/redis');
const client = require('prom-client');

const router = Router();

// ── Prometheus Metrics Setup ─────────────────────────────────────────────────
const register = new client.Registry();

// Default Node.js metrics (event loop lag, heap usage, etc.)
client.collectDefaultMetrics({ register });

// Custom metrics
const httpRequestDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
});
register.registerMetric(httpRequestDuration);

// Query the indexed due queue only. Never use account or payment IDs as labels.
const overdue = new client.Gauge({
  name: 'payment_outbox_oldest_due_seconds',
  help: 'Seconds since the earliest dispatch became due',
  async collect() {
    const { rows: [row] } = await query(
      `SELECT COALESCE(EXTRACT(epoch FROM NOW()-MIN(next_attempt_at)),0) AS age
       FROM outbox_events WHERE status='pending' AND next_attempt_at<=NOW()`);
    this.set(Number(row.age));
  },
});
register.registerMetric(overdue);

register.registerMetric(new client.Gauge({
  name: 'payment_review_queue_size',
  help: 'Quarantined provider jobs awaiting reconciliation',
  async collect() {
    const { rows: [row] } = await query(
      "SELECT count(*) AS total FROM outbox_events WHERE status='failed' AND event_type='charge'");
    this.set(Number(row.total));
  },
}));

register.registerMetric(new client.Gauge({
  name: 'payment_oldest_reservation_seconds',
  help: 'Age of the oldest open wallet reservation',
  async collect() {
    const { rows: [row] } = await query(
      `SELECT COALESCE(EXTRACT(epoch FROM NOW()-MIN(created_at)),0) AS age
       FROM ledger_entries WHERE type IN ('payment','refund') AND metadata->>'flow'='v2'
         AND status IN ('pending','approved','processing','completed')`);
    this.set(Number(row.age));
  },
}));

// ── Health Check ─────────────────────────────────────────────────────────────
router.get('/health', async (req, res) => {
  const [postgresOk, redisOk] = await Promise.all([
    dbHealthCheck(),
    redisHealthCheck(),
  ]);

  const allHealthy = postgresOk && redisOk;

  res.status(allHealthy ? 200 : 503).json({
    status: allHealthy ? 'ok' : 'degraded',
    provider: config.provider,
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    services: {
      postgres: postgresOk ? 'connected' : 'disconnected',
      redis: redisOk ? 'connected' : 'disconnected',
    },
  });
});

// ── Prometheus Metrics Endpoint ──────────────────────────────────────────────
router.get('/metrics', async (req, res, next) => {
  try {
    const output = await register.metrics();
    res.set('Content-Type', register.contentType);
    res.end(output);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.httpRequestDuration = httpRequestDuration;
module.exports.metricsRegister = register;
