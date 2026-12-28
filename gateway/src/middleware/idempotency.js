const { createHash } = require('node:crypto');
const { getClient } = require('../config/database');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function idempotency(req, res, next) {
  const key = req.headers['idempotency-key'];
  if (!key || !/^[!-~]{1,255}$/.test(key) || key.startsWith('v2:')) {
    return res.status(400).json({ error: 'Missing or invalid Idempotency-Key' });
  }
  req.idempotencyKey = key;
  next();
}

// The unique insert waits for a concurrent owner to commit or roll back. The
// response and all money-related writes commit together, including on retries.
async function transact(req, res, next, operation, work) {
  let client;
  try {
    const raw = req.idempotencyKey;
    const key = 'v2:' + digest([req.user.id, operation, raw]);
    const fields = Object.entries(req.body).sort(([a], [b]) => a.localeCompare(b));
    // Resource-specific writes bind the key to the original payment as well as the body.
    const hash = digest(req.params?.id && operation !== 'topup' ? [req.params.id.toLowerCase(), fields] : fields);
    client = await getClient();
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
        return res.status(stored.response_code).json(stored.response_body);
      }
      return res.status(409).json({ error: 'Idempotency key conflict' });
    }
    // Pre-upgrade keys were global. Never replay an unscoped response or redo its transfer.
    const legacy = await client.query(
      'SELECT 1 FROM idempotency_keys WHERE key=$1 UNION ALL SELECT 1 FROM ledger_entries WHERE idempotency_key=$1',
      [raw]);
    if (legacy.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Legacy key requires reconciliation' });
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
    return res.status(status).json(body);
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    return next(err);
  } finally {
    client?.release();
  }
}

module.exports = { idempotency, transact };
