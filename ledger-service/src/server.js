// =============================================================================
// Ledger Service — Server Entry Point
// =============================================================================
// Starts a minimal Express health server and the Redis Streams settlement
// consumer. Handles graceful shutdown of all connections.
// =============================================================================

const express = require('express');
const config = require('./config');
const logger = require('./logger');
const consumer = require('./consumer');
const settlement = require('./settlement');

const app = express();

// ── Health Endpoint ──────────────────────────────────────────────────────────
app.get('/health', async (req, res) => {
  const dbOk = await settlement.healthCheck();
  const redisOk = await consumer.redisHealthCheck();

  const status = dbOk && redisOk ? 'ok' : 'degraded';

  res.status(status === 'ok' ? 200 : 503).json({
    status,
    service: 'ledger-service',
    checks: {
      postgres: dbOk ? 'connected' : 'disconnected',
      redis: redisOk ? 'connected' : 'disconnected',
    },
    uptime: process.uptime(),
  });
});

// ── Start Server ─────────────────────────────────────────────────────────────
const server = app.listen(config.port, () => {
  logger.info(`Ledger service running on port ${config.port}`, {
    env: config.env,
    port: config.port,
    stream: config.ledgerStream.name,
    consumerGroup: config.ledgerStream.consumerGroup,
  });

  // Start the Redis Streams consumer after the HTTP server is ready
  consumer.start().catch((err) => {
    logger.error('Fatal: consumer failed to start', { error: err.message });
    process.exit(1);
  });
});

// ── Graceful Shutdown ────────────────────────────────────────────────────────
const shutdown = async (signal) => {
  logger.info(`${signal} received. Starting graceful shutdown...`);

  server.close(async () => {
    logger.info('HTTP server closed');

    try {
      await consumer.stop();
      await settlement.close();
      await require('./tracing').shutdown();
      logger.info('Graceful shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error('Error during shutdown', { error: err.message });
      process.exit(1);
    }
  });

  // Force shutdown after 30 seconds
  setTimeout(() => {
    logger.error('Forced shutdown — timeout exceeded');
    process.exit(1);
  }, 30000);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise Rejection', { reason: reason?.message || reason });
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception', { error: err.message, stack: err.stack });
  process.exit(1);
});

module.exports = server;
