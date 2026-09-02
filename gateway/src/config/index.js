// =============================================================================
// Centralized Configuration
// =============================================================================
// Loads all environment variables with validation and sensible defaults.
// =============================================================================

const config = {
  // ── General ────────────────────────────────────────────────────────────
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT, 10) || 3000,
  logLevel: process.env.LOG_LEVEL || 'info',

  // ── PostgreSQL ─────────────────────────────────────────────────────────
  database: {
    url: process.env.DATABASE_URL || 'postgresql://gateway_user:gateway_secret_password@localhost:5432/payments_db',
    poolSize: parseInt(process.env.DB_POOL_SIZE, 10) || 20,
    idleTimeoutMs: parseInt(process.env.DB_IDLE_TIMEOUT, 10) || 30000,
    connectionTimeoutMs: parseInt(process.env.DB_CONNECTION_TIMEOUT, 10) || 5000,
  },

  // ── Redis ──────────────────────────────────────────────────────────────
  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
  },

  // ── JWT ────────────────────────────────────────────────────────────────
  jwt: {
    secret: process.env.JWT_SECRET || 'dev-jwt-secret-change-me',
    expiry: process.env.JWT_EXPIRY || '15m',
    refreshExpiry: process.env.JWT_REFRESH_EXPIRY || '7d',
  },

  // ── Stripe ─────────────────────────────────────────────────────────────
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder',
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || 'whsec_placeholder',
  },

  // ── AI Engine ──────────────────────────────────────────────────────────
  aiEngine: {
    url: process.env.AI_ENGINE_URL || 'http://localhost:8000',
  },

  // ── Rate Limiting ──────────────────────────────────────────────────────
  rateLimit: {
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60000,
    maxRequests: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS, 10) || 5,
  },

  // ── Redis Streams ──────────────────────────────────────────────────────
  fraudStream: {
    name: process.env.FRAUD_STREAM_NAME || 'fraud:transactions',
  },
};

// ── Validation ─────────────────────────────────────────────────────────────
const requiredInProduction = ['JWT_SECRET', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'];

if (config.env === 'production') {
  const missing = requiredInProduction.filter((key) => !process.env[key] || process.env[key].includes('placeholder'));
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables for production: ${missing.join(', ')}`);
  }
}

module.exports = config;
