// =============================================================================
// Server Entry Point
// =============================================================================
// Initializes database pool, Redis client, and starts the Express server.
// =============================================================================

const app = require('./app');
const config = require('./config');
const logger = require('./utils/logger');
const { pool } = require('./config/database');
const { redis } = require('./config/redis');
const outboxDispatcher = require('./services/outboxDispatcher');

const PORT = config.port;

// ── Start Server ─────────────────────────────────────────────────────────────
const server = app.listen(PORT, () => {
  logger.info(`🚀 Fintech Payment Gateway running on port ${PORT}`, {
    env: config.env,
    port: PORT,
  });

  // Start outbox event dispatcher (polls Postgres, publishes to Redis)
  if (process.env.DISPATCH_MODE !== 'external') outboxDispatcher.start();
});

// ── Graceful Shutdown ────────────────────────────────────────────────────────
const shutdown = async (signal) => {
  logger.info(`${signal} received. Starting graceful shutdown...`);

  // Stop outbox dispatcher first (no new publishes)
  const drained = outboxDispatcher.stop();

  // Stop accepting new connections
  server.close(async () => {
    logger.info('HTTP server closed');

    try {
      // Close database pool
      await drained;
      await pool.end();
      logger.info('PostgreSQL pool closed');

      // Close Redis connection
      await redis.quit();
      await require('./services/tracing').shutdown();
      logger.info('Redis connection closed');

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

// ── Unhandled Rejection / Exception Handlers ─────────────────────────────────
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise Rejection', { reason: reason?.message || reason });
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception', { error: err.message, stack: err.stack });
  process.exit(1);
});

module.exports = server;
