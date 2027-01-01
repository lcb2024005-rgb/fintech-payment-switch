const { createHash } = require('node:crypto');
const { Counter, Gauge } = require('prom-client');
const { getClient } = require('../config/database');
const tracing = require('../services/tracing');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function idempotency(req, res, next) {
  const key = req.headers['idempotency-key'];
  if (!key || !/^[!-~]{1,255}$/.test(key) || key.startsWith('v2:')) {
    return res.status(400).json({ error: 'Missing or invalid Idempotency-Key' });
  }
  req.idempotencyKey = key;
  next();
}

// Only simultaneous, identical writes share a promise on this gateway. Other
// replicas and all later attempts still resolve the key through PostgreSQL.
const pending = new Map();
const coalesced = new Counter({
  name: 'payment_idempotency_coalesced_total',
  help: 'Matching writes that joined a local transaction already in progress',
  registers: [],
});
const inflight = new Gauge({
  name: 'payment_idempotency_inflight',
  help: 'Distinct local write attempts, including those waiting for a database connection',
  registers: [],
  collect() { this.set(pending.size); },
});

async function transact(req, res, next, operation, work, resourceId) {
  try {
    const raw = req.idempotencyKey;
    const key = 'v2:' + digest([req.user.id, operation, raw]);
    const fields = Object.entries(req.body || {}).sort(([a], [b]) => a.localeCompare(b));
    // Preserve existing digests. Resource-specific writes must include the URL target.
    const hash = digest(resourceId ? [resourceId, fields] : fields);
    const match = key + ':' + hash;
    let attempt = pending.get(match);
    if (attempt) {
      coalesced.inc();
    } else {
      attempt = tracing.run('accept.'+operation, null, () => execute(raw, key, hash, work))
        .finally(() => pending.delete(match));
      pending.set(match, attempt);
    }
    const { status, body } = await attempt;
    if (!res.destroyed) return res.status(status).json(body);
  } catch (err) {
    return next(err);
  }
}

// The unique insert waits for a competing owner to commit or roll back.
// Always release the connection before any response is written to a socket.
async function execute(raw, key, hash, work) {
  const client = await getClient();
  let discard;
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      'INSERT INTO idempotency_keys(key, payload_hash) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING key',
      [key, hash]
    );
    if (!claim.rowCount) {
      const { rows: [stored] } = await client.query(
        'SELECT * FROM idempotency_keys WHERE key=$1', [key]);
      await client.query('ROLLBACK');
      if (stored?.status === 'completed' && stored.payload_hash === hash) {
        return { status: stored.response_code, body: stored.response_body };
      }
      return { status: 409, body: { error: 'Idempotency key conflict' } };
    }
    // Pre-upgrade keys were global. Never replay an unscoped response or redo its transfer.
    const legacy = await client.query(
      'SELECT 1 FROM idempotency_keys WHERE key=$1 UNION ALL SELECT 1 FROM ledger_entries WHERE idempotency_key=$1',
      [raw]);
    if (legacy.rowCount) {
      await client.query('ROLLBACK');
      return { status: 409, body: { error: 'Legacy key requires reconciliation' } };
    }
    const { status, body } = await work(client, key);
    if (status >= 400) {
      await client.query('ROLLBACK');
    } else {
      await client.query(
        `UPDATE idempotency_keys SET status='completed', response_code=$2, response_body=$3,
           expires_at='infinity' WHERE key=$1`, [key, status, JSON.stringify(body)]);
      await client.query('COMMIT');
    }
    return { status, body };
  } catch (err) {
    // A failed rollback leaves the connection unsafe for the next request.
    await client.query('ROLLBACK').catch(rollbackError => { discard = rollbackError; });
    throw err;
  } finally {
    client.release(discard);
  }
}

module.exports = { idempotency, transact, coalesced, inflight };
