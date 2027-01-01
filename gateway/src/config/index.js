// =============================================================================
// Centralized Configuration
// =============================================================================
// Loads all environment variables with validation and sensible defaults.
// =============================================================================

const config = {
  // ── General ────────────────────────────────────────────────────────────
  env: process.env.NODE_ENV || 'development',
  publicSandbox: process.env.PUBLIC_SANDBOX === 'true',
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
  provider: process.env.PAYMENT_PROVIDER || 'stripe-test',
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder',
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || 'whsec_placeholder',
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
if (!['stripe-test', 'simulated'].includes(config.provider) ||
    (config.provider === 'simulated' && !['test', 'development'].includes(config.env))) {
  throw new Error('Select stripe-test or explicitly enable simulated payments in development/test');
}
// Standard test secret (including offline fixtures) or a temporary claimable sandbox.
if (!/^(?:sk_test_[a-zA-Z0-9_]+|rkcs_test_[a-zA-Z0-9]{20,})$/.test(config.stripe.secretKey)) {
  throw new Error('Only Stripe test keys are supported by this simulator');
}
function requireSecrets(keys) {
  const missing = keys.filter(key => !process.env[key] || /placeholder|replace_with/i.test(process.env[key]));
  if (missing.length) throw new Error(`Missing required environment variables for production: ${missing.join(', ')}`);
}

config.validateWorker = lane => {
  if (config.env === 'production' && lane !== 'streams') requireSecrets(['STRIPE_SECRET_KEY']);
};

config.validateHttp = () => {
  if (config.publicSandbox && (config.provider !== 'simulated' || config.env !== 'test' ||
      process.env.STRIPE_SECRET_KEY || process.env.STRIPE_WEBHOOK_SECRET || !process.env.JWT_SECRET ||
      config.jwt.secret.length < 32 || /change-me|change-in-production/i.test(config.jwt.secret))) {
    throw Error('Public sandbox requires test mode, a private JWT secret, simulated payments and no Stripe secrets');
  }
  if (!['embedded','external'].includes(process.env.DISPATCH_MODE || 'embedded')) {
    throw new Error('DISPATCH_MODE must be embedded or external');
  }
  if (config.env !== 'production') return;
  if (config.jwt.secret.length < 32 || /change-me|change-in-production/i.test(config.jwt.secret)) {
    throw new Error('Use a private, randomly generated JWT_SECRET of at least 32 characters');
  }
  requireSecrets(['JWT_SECRET','STRIPE_SECRET_KEY','STRIPE_WEBHOOK_SECRET']);
};

module.exports = config;
