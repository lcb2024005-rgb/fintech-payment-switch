// =============================================================================
// Express Application Setup
// =============================================================================
// Configures middleware stack and mounts all route handlers.
// =============================================================================

require('./config').validateHttp();
const { publicSandbox } = require('./config');
const express = require('express');
const path = require('node:path');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

const { ipBlocker } = require('./middleware/ipBlocker');
const { payloadSizeGuard } = require('./middleware/security');
const { errorHandler } = require('./middleware/errorHandler');
const { httpRequestDuration } = require('./routes/health');

// Route imports
const authRoutes = require('./routes/auth');
const paymentRoutes = require('./routes/payments');
const walletRoutes = require('./routes/wallets');
const webhookRoutes = require('./routes/webhooks');
const healthRoutes = require('./routes/health');

const app = express();
if (process.env.TRUSTED_PROXY_CIDRS) {
  app.set('trust proxy', process.env.TRUSTED_PROXY_CIDRS.split(',').map(s => s.trim()));
}

// =============================================================================
// Global Middleware Stack (order matters)
// =============================================================================

// 1. Security headers (Helmet)
app.use(helmet());

// 2. Keep private JSON and operational responses out of shared caches.
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Browser access is same-origin unless a specific frontend origin is configured.
app.use(cors({
  origin: process.env.CORS_ORIGIN ? [process.env.CORS_ORIGIN] : false,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
}));

// 3. Request timing for Prometheus metrics
app.use((req, res, next) => {
  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    end({
      method: req.method,
      route: req.route ? (req.baseUrl + req.route.path) : 'unmatched',
      status_code: res.statusCode,
    });
  });
  next();
});

if (publicSandbox) {
  // Only the customer-facing simulator is available on a public trial domain.
  app.use(['/metrics','/api/v1/admin','/api/v1/reviews','/api/v1/webhooks'],
    (req,res) => res.sendStatus(404));
  const { rateLimiter } = require('./middleware/rateLimiter');
  const writes = rateLimiter({keyPrefix:'sandbox-writes',maxRequests:80,windowMs:60000});
  app.use('/api/v1', (req,res,next) => req.method === 'POST' ? writes(req,res,next) : next());
}

// 4. IP Blocker — never block signed callbacks or health probes
app.use('/api/v1/auth', ipBlocker);
app.use('/api/v1/payments', ipBlocker);
app.use('/api/v1/wallets', ipBlocker);
app.use('/api/v1/reviews', ipBlocker);
app.use('/api/v1/admin', ipBlocker);

// 5. HTTP request logging
app.use(morgan('combined', {
  skip: (req) => publicSandbox || req.path === '/health' || req.path === '/metrics',
}));

// 6. Payload size enforcement (10KB max) — secondary defense.
// Signed provider events can be larger and have their own limit in the webhook router.
const limitApiPayload = payloadSizeGuard(10240);
app.use((req, res, next) => (
  req.path.startsWith('/api/v1/webhooks') ? next() : limitApiPayload(req, res, next)
));

// 7. JSON body parser (with built-in size limit)
// NOTE: Webhook routes need raw body, so they use express.raw() in their own router.
// This middleware must come AFTER webhook routes are mounted if they share a prefix,
// but since webhooks are on /api/v1/webhooks with their own parser, this is safe.
app.use((req, res, next) => {
  // Skip JSON parsing for webhook endpoints (they need raw body)
  if (req.path.startsWith('/api/v1/webhooks')) {
    return next();
  }
  express.json({ limit: '10kb' })(req, res, next);
});

// =============================================================================
// Route Mounting
// =============================================================================

// Health & metrics (no auth required)
app.use('/', healthRoutes);

// The wallet uses same-origin API requests and locally hosted assets only.
if (publicSandbox) {
  const page = require('node:fs').readFileSync(path.join(__dirname,'../public/index.html'),'utf8')
    .replace('</head>', '<meta name="switch-sandbox"></head>');
  app.get(['/','/index.html'], (req,res) => res.type('html').send(page));
}
app.use(express.static(path.join(__dirname, '../public'), { cacheControl: false }));

// Webhook routes (raw body parser, no standard JSON parsing)
app.use('/api/v1/webhooks', webhookRoutes);

// Auth routes (rate-limited)
app.use('/api/v1/auth', authRoutes);

// Payment routes (auth + idempotency + security)
app.use('/api/v1/payments', paymentRoutes);

// Wallet routes (auth + idempotency)
app.use('/api/v1/wallets', walletRoutes);
app.use('/api/v1/reviews', require('./routes/reviews'));
app.use('/api/v1/admin', require('./routes/admin'));

// =============================================================================
// 404 Handler
// =============================================================================
app.use((req, res) => {
  res.status(404).json({
    error: 'Not Found',
    message: `Route ${req.method} ${req.path} does not exist.`,
  });
});

// =============================================================================
// Global Error Handler (must be last)
// =============================================================================
app.use(errorHandler);

module.exports = app;
