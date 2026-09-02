// =============================================================================
// Health & Metrics Routes
// =============================================================================

const { Router } = require('express');
const { healthCheck: dbHealthCheck } = require('../config/database');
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

const paymentCounter = new client.Counter({
  name: 'payments_processed_total',
  help: 'Total number of payment transactions processed',
  labelNames: ['status'],
});
register.registerMetric(paymentCounter);

const fraudDetectionCounter = new client.Counter({
  name: 'fraud_detections_total',
  help: 'Total transactions flagged as fraudulent',
});
register.registerMetric(fraudDetectionCounter);

const blockedIpsGauge = new client.Gauge({
  name: 'blocked_ips_current',
  help: 'Current number of blocked IPs',
});
register.registerMetric(blockedIpsGauge);

// ── Health Check ─────────────────────────────────────────────────────────────
router.get('/health', async (req, res) => {
  const [postgresOk, redisOk] = await Promise.all([
    dbHealthCheck(),
    redisHealthCheck(),
  ]);

  const allHealthy = postgresOk && redisOk;

  res.status(allHealthy ? 200 : 503).json({
    status: allHealthy ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    services: {
      postgres: postgresOk ? 'connected' : 'disconnected',
      redis: redisOk ? 'connected' : 'disconnected',
    },
  });
});

// ── Prometheus Metrics Endpoint ──────────────────────────────────────────────
router.get('/metrics', async (req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});

module.exports = router;
module.exports.httpRequestDuration = httpRequestDuration;
module.exports.paymentCounter = paymentCounter;
module.exports.fraudDetectionCounter = fraudDetectionCounter;
module.exports.blockedIpsGauge = blockedIpsGauge;
module.exports.metricsRegister = register;
