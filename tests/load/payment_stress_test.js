// =============================================================================
// k6 Stress Test — POST /api/v1/payments
// =============================================================================
// Simulates 500 concurrent virtual users hammering the payment endpoint to
// validate system stability under extreme concurrency.
//
// Prerequisites:
//   1. All containers are running: docker compose up -d --build
//   2. Seed test users:            docker compose exec gateway node /app/scripts/seed.js
//      (or run:                    node scripts/seed.js  with DATABASE_URL pointed at localhost)
//   3. Install k6:                 choco install k6  /  brew install k6
//
// Usage:
//   k6 run tests/load/payment_stress_test.js
//   k6 run --out json=results.json tests/load/payment_stress_test.js
// =============================================================================

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

// ── Custom Metrics ──────────────────────────────────────────────────────────
const paymentSuccess = new Rate('payment_success');
const paymentDuration = new Trend('payment_duration', true);

// ── Load Profile ────────────────────────────────────────────────────────────
// Ramp up → sustained load → ramp down
export const options = {
  stages: [
    { duration: '1m', target: 500 },   // Ramp UP to 500 VUs over 1 minute
    { duration: '2m', target: 500 },   // HOLD at 500 VUs for 2 minutes
    { duration: '30s', target: 0 },    // Ramp DOWN to 0 VUs
  ],

  // ── Pass/Fail Thresholds ────────────────────────────────────────────────
  thresholds: {
    // 99% of requests must return HTTP 2xx (200/201)
    payment_success: [{ threshold: 'rate>0.99', abortOnFail: false }],

    // p95 response time must be under 250ms
    http_req_duration: [{ threshold: 'p(95)<250', abortOnFail: false }],

    // Additional guardrails
    http_req_failed: [{ threshold: 'rate<0.01', abortOnFail: false }],
  },
};

// ── Configuration ───────────────────────────────────────────────────────────
const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';
const JWT_SECRET = __ENV.JWT_SECRET || 'dev-jwt-secret-change-me';

// =============================================================================
// JWT Generation (HS256)
// =============================================================================
// k6 doesn't have native JWT signing, so we construct the token manually
// using the HMAC-SHA256 algorithm that matches the gateway's jsonwebtoken lib.
//
// We pre-compute a long-lived token in the setup() phase so every VU reuses it.
// =============================================================================

function base64UrlEncode(str) {
  // k6's encoding module provides base64 encoding
  const encoded = encoding.b64encode(str, 'rawstd');
  return encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

import encoding from 'k6/encoding';
import crypto from 'k6/crypto';

/**
 * Build an HS256 JWT token with the given payload.
 * Uses the same algorithm as the gateway's `jsonwebtoken` library.
 */
function createJWT(payload, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };

  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));

  const signingInput = `${headerB64}.${payloadB64}`;

  // HMAC-SHA256 signature
  const signatureBytes = crypto.hmac('sha256', secret, signingInput, 'base64rawstd');
  const signatureB64Url = signatureBytes.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  return `${signingInput}.${signatureB64Url}`;
}

// =============================================================================
// Setup — runs once before VUs start
// =============================================================================
// Fetches user IDs from the database by logging in, then generates a
// long-lived JWT for the sender (alice).
// =============================================================================

export function setup() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('  💳 Fintech Payment Switch — Stress Test');
  console.log('  Target: POST /api/v1/payments');
  console.log(`  Base URL: ${BASE_URL}`);
  console.log('  VUs: 500 | Ramp: 1m up → 2m hold → 30s down');
  console.log('═══════════════════════════════════════════════════════════════');

  // ── Step 1: Login as alice to get her user ID ───────────────────────────
  const loginRes = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ email: 'alice@fintech.test', password: 'password123' }),
    { headers: { 'Content-Type': 'application/json' } }
  );

  let aliceId, bobId;

  if (loginRes.status === 200) {
    const loginBody = JSON.parse(loginRes.body);
    aliceId = loginBody.user?.id;
    console.log(`  ✅ Alice logged in (ID: ${aliceId})`);
  } else {
    console.log(`  ⚠️  Alice login failed (${loginRes.status}). Attempting with demo user...`);
    // Fallback: try demo user
    const demoLoginRes = http.post(
      `${BASE_URL}/api/v1/auth/login`,
      JSON.stringify({ email: 'demo@fintech.io', password: 'password123' }),
      { headers: { 'Content-Type': 'application/json' } }
    );
    if (demoLoginRes.status === 200) {
      const demoBody = JSON.parse(demoLoginRes.body);
      aliceId = demoBody.user?.id;
      console.log(`  ✅ Demo user logged in (ID: ${aliceId})`);
    }
  }

  // ── Step 2: Login as bob to get the recipient ID ────────────────────────
  const bobLoginRes = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ email: 'bob@fintech.test', password: 'password123' }),
    { headers: { 'Content-Type': 'application/json' } }
  );

  if (bobLoginRes.status === 200) {
    const bobBody = JSON.parse(bobLoginRes.body);
    bobId = bobBody.user?.id;
    console.log(`  ✅ Bob logged in (ID: ${bobId})`);
  }

  if (!aliceId || !bobId) {
    console.error('  ❌ FATAL: Could not retrieve user IDs. Run seed first:');
    console.error('     docker compose exec gateway node /app/scripts/seed.js');
    console.error('     — or — node scripts/seed.js');
    return { abort: true };
  }

  // ── Step 3: Generate a long-lived JWT for alice ─────────────────────────
  // Token expires in 1 hour — more than enough for the load test
  const now = Math.floor(Date.now() / 1000);
  const jwtPayload = {
    id: aliceId,
    email: 'alice@fintech.test',
    iat: now,
    exp: now + 3600, // 1 hour
  };

  const token = createJWT(jwtPayload, JWT_SECRET);
  console.log(`  🔑 JWT generated (expires in 1h)`);
  console.log('═══════════════════════════════════════════════════════════════\n');

  return {
    token,
    senderId: aliceId,
    recipientId: bobId,
  };
}

// =============================================================================
// Default Function — executed by every VU on each iteration
// =============================================================================

export default function (data) {
  if (data.abort) {
    console.error('Aborting: setup failed.');
    return;
  }

  // ── Generate a unique Idempotency-Key for EVERY request ─────────────────
  // This is CRITICAL: reusing keys would hit the idempotency cache and
  // short-circuit the actual payment processing we're trying to stress.
  const idempotencyKey = uuidv4();

  // ── Payment payload ────────────────────────────────────────────────────
  // Small amounts to avoid draining the wallet too fast during the test.
  const payload = JSON.stringify({
    recipientId: data.recipientId,
    amount: 0.01,
    currency: 'USD',
    description: `k6-stress-test-${idempotencyKey}`,
  });

  // ── Send payment request ───────────────────────────────────────────────
  const res = http.post(`${BASE_URL}/api/v1/payments`, payload, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.token}`,
      'Idempotency-Key': idempotencyKey,
    },
    tags: { name: 'CreatePayment' },
  });

  // ── Assertions ─────────────────────────────────────────────────────────
  const success = check(res, {
    'status is 2xx': (r) => r.status >= 200 && r.status < 300,
    'has payment ID': (r) => {
      try {
        const body = JSON.parse(r.body);
        return body.payment && body.payment.id;
      } catch {
        return false;
      }
    },
    'response time < 500ms': (r) => r.timings.duration < 500,
  });

  // Record custom metrics
  paymentSuccess.add(success);
  paymentDuration.add(res.timings.duration);

  // ── Pacing ─────────────────────────────────────────────────────────────
  // Small sleep to simulate realistic user behavior and prevent pure CPU burn
  sleep(Math.random() * 0.5 + 0.1); // 100–600ms between requests
}

// =============================================================================
// Teardown — runs once after all VUs finish
// =============================================================================

export function teardown(data) {
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('  📊 Stress Test Complete');
  console.log('  → Run the reconciliation audit to verify financial integrity:');
  console.log('    node scripts/reconcile_ledger.js');
  console.log('═══════════════════════════════════════════════════════════════');
}
