// =============================================================================
// Health & Metrics Routes
// =============================================================================

const { Router } = require('express');
const config = require('../config');
const { healthCheck: dbHealthCheck, query } = require('../config/database');
const { snapshot } = require('../services/operations');
const { coalesced, inflight } = require('../middleware/idempotency');
const { healthCheck: redisHealthCheck } = require('../config/redis');
const client = require('prom-client');

const router = Router();

// ── Prometheus Metrics Setup ─────────────────────────────────────────────────
const register = new client.Registry();
register.registerMetric(coalesced);
register.registerMetric(inflight);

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

// Never use account or payment IDs as labels.
const gauge = (name, help, labelNames = []) =>
  new client.Gauge({ name, help, labelNames, registers: [register] });
const overdue = gauge('payment_outbox_oldest_due_seconds', 'Seconds since the earliest dispatch became due');
const laneOverdue = gauge('payment_outbox_lane_oldest_due_seconds', 'Seconds since the oldest due job in each dispatch lane', ['lane']);
const stalled = gauge('payment_stalled_total_current', 'Open payments or refunds older than fifteen minutes');
const failed = gauge('payment_quarantined_jobs', 'Quarantined outbox jobs');
const unfunded = gauge('payment_unfunded_chargebacks', 'Open chargebacks whose amount could not be held');
const exceptions = gauge('payment_provider_exceptions', 'Unresolved differences from provider records');
const dead = gauge('payment_dead_letters', 'Messages in dead-letter streams');
const workers = gauge('payment_worker_up', 'Consumer heartbeat present in the last 45 seconds', ['worker']);
const entries = gauge('payment_stream_entries', 'Unread and in-flight stream entries', ['worker']);
const oldest = gauge('payment_stream_oldest_seconds', 'Seconds since publication of the oldest remaining stream entry', ['worker']);
const redisUp = gauge('payment_redis_up', 'Redis operational signals available');

register.registerMetric(new client.Gauge({
  name: 'payment_review_queue_size',
  help: 'Quarantined provider jobs awaiting reconciliation',
  async collect() {
    const { rows: [row] } = await query(
      "SELECT count(*) AS total FROM outbox_events WHERE status='failed' AND event_type IN ('charge','refund')");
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
         AND metadata->>'chargeback' IS NULL AND status IN ('pending','approved','processing','completed')`);
    this.set(Number(row.age));
  },
}));

const PAYMENT_STATES = [
  'pending', 'approved', 'processing', 'completed', 'settled', 'blocked', 'failed', 'canceled', 'refunded',
];

register.registerMetric(new client.Gauge({
  name: 'payment_entries_by_state',
  help: 'Unfinished payments and refunds of any age, and finished ones created in the last five minutes',
  labelNames: ['status'],
  async collect() {
    const { rows } = await query(
      // Each scrape must stay cheap as history grows, so finished work is counted over a short window.
      `SELECT status, count(*)::int AS total FROM ledger_entries
       WHERE type IN ('payment','refund') AND (status IN ('pending','approved','processing','completed')
         OR created_at >= NOW() - INTERVAL '5 minutes') GROUP BY status`);
    const counts = new Map(rows.map((row) => [row.status, Number(row.total)]));
    for (const state of PAYMENT_STATES) {
      this.set({ status: state }, counts.get(state) || 0);
    }
  },
}));

register.registerMetric(new client.Gauge({
  name: 'payment_settlement_duration_seconds',
  help: 'Payment creation to settlement duration quantiles over the last five minutes',
  labelNames: ['quantile'],
  async collect() {
    const { rows: [row] } = await query(
      `SELECT
         percentile_cont(0.50) WITHIN GROUP (ORDER BY GREATEST(0, EXTRACT(epoch FROM (s.settled_at - l.created_at)))) AS p50,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY GREATEST(0, EXTRACT(epoch FROM (s.settled_at - l.created_at)))) AS p95,
         percentile_cont(0.99) WITHIN GROUP (ORDER BY GREATEST(0, EXTRACT(epoch FROM (s.settled_at - l.created_at)))) AS p99,
         count(*)::int AS total
       FROM settlements s
       JOIN ledger_entries l ON l.payment_id = s.payment_id
       WHERE s.settled_at >= NOW() - INTERVAL '5 minutes'`);
    this.reset();
    if (Number(row?.total) > 0) {
      this.set({ quantile: '0.5' }, Number(row.p50));
      this.set({ quantile: '0.95' }, Number(row.p95));
      this.set({ quantile: '0.99' }, Number(row.p99));
    }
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
    const health = await snapshot();
    overdue.set(health.lag);
    for (const [lane, age] of Object.entries(health.dispatchLagSeconds)) laneOverdue.set({ lane }, age);
    stalled.set(health.stalled);
    failed.set(health.failed);
    unfunded.set(health.unfunded);
    exceptions.set(health.exceptions);
    dead.set(health.deadLetters ?? NaN);
    redisUp.set(Number(health.redis));
    for (const [worker, up] of Object.entries(health.workers)) workers.set({ worker }, Number(up));
    for (const [worker, queue] of Object.entries(health.streamBacklog)) {
      entries.set({ worker }, queue?.entries ?? NaN);
      oldest.set({ worker }, queue?.oldestSeconds ?? NaN);
    }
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
