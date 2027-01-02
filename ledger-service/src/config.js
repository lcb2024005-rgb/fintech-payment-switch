// =============================================================================
// Ledger Service — Centralized Configuration
// =============================================================================
// Loads all environment variables with sensible defaults.
// =============================================================================

const { randomUUID } = require('node:crypto');
const { hostname } = require('node:os');

const config = {
  // ── General ────────────────────────────────────────────────────────────
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT, 10) || 3001,
  logLevel: process.env.LOG_LEVEL || 'info',

  // ── PostgreSQL ─────────────────────────────────────────────────────────
  database: {
    url: process.env.DATABASE_URL || 'postgresql://gateway_user:gateway_secret_password@localhost:5432/payments_db',
    poolSize: parseInt(process.env.DB_POOL_SIZE, 10) || 10,
    idleTimeoutMs: parseInt(process.env.DB_IDLE_TIMEOUT, 10) || 30000,
    connectionTimeoutMs: parseInt(process.env.DB_CONNECTION_TIMEOUT, 10) || 5000,
  },

  // ── Redis ──────────────────────────────────────────────────────────────
  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
  },

  // ── Redis Streams ──────────────────────────────────────────────────────
  ledgerStream: {
    name: process.env.LEDGER_STREAM_NAME || 'ledger:settlements',
    consumerGroup: process.env.LEDGER_CONSUMER_GROUP || 'settlement-group',
    // Replicas can share a hostname, and process IDs can be reused on restart.
    consumerName: `${hostname()}-${randomUUID()}`,
    batchSize: parseInt(process.env.LEDGER_BATCH_SIZE, 10) || 50,
    blockMs: parseInt(process.env.LEDGER_BLOCK_MS, 10) || 5000,
  },
};

module.exports = config;
