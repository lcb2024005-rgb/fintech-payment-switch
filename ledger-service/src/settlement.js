// Only this service can post a v2 payment. Stream fields are untrusted hints.
const { Pool } = require('pg');
const config = require('./config');
const logger = require('./logger');

// ── PostgreSQL Connection Pool ───────────────────────────────────────────────
const pool = new Pool({
  connectionString: config.database.url,
  max: config.database.poolSize,
  idleTimeoutMillis: config.database.idleTimeoutMs,
  connectionTimeoutMillis: config.database.connectionTimeoutMs,
});

pool.on('connect', () => {
  logger.debug('New PostgreSQL client connected');
});

pool.on('error', (err) => {
  logger.error('Unexpected PostgreSQL pool error', { error: err.message });
});

function isPaymentId(id) {
  return typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
}

async function settle({ payment_id: id }) {
  if (!isPaymentId(id)) {
    return false;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [entry] } = await client.query(
      `SELECT * FROM ledger_entries WHERE payment_id=$1 AND type IN ('payment','refund')
       AND metadata->>'flow'='v2' FOR UPDATE`, [id]);
    if (!entry || entry.status !== 'completed') {
      // Unknown, legacy and out-of-order notifications cannot authorize a transfer.
      // A legitimate transition to completed always creates its own durable event.
      await client.query('ROLLBACK');
      if (entry?.status !== 'settled') logger.warn('Ignoring unauthorized settlement', { id });
      return true;
    }
    const { sender_id: sender, recipient_id: recipient, amount, currency, fraud_score: score } = entry;
    if (!sender || !recipient || sender === recipient || currency !== 'USD') throw Error('Invalid wallets');
    if (entry.type === 'refund') {
      // Serialize partial returns on the original settlement and check the cap
      // independently of the gateway before posting either balance.
      const original = await client.query(
        `SELECT payment_id FROM settlements WHERE payment_id=$1 AND sender_id=$2
           AND recipient_id=$3 AND currency='USD' FOR UPDATE`,
        [entry.original_payment_id, recipient, sender]);
      if (!entry.provider_refund_id || !original.rowCount) throw Error('Missing refund evidence');
      const remaining = await client.query(
        `SELECT 1 FROM settlements s WHERE payment_id=$1 AND amount >= $2::numeric + (
          SELECT COALESCE(sum(r.amount),0) FROM ledger_entries r
          WHERE r.original_payment_id=s.payment_id AND r.status='settled')`,
        [entry.original_payment_id, amount]);
      if (!remaining.rowCount) throw Error('Refund cap exceeded');
    } else if (!entry.stripe_payment_intent_id || score == null) {
      throw Error('Missing settlement evidence');
    }
    const wallets = await client.query(
      `SELECT user_id FROM wallets WHERE user_id IN ($1,$2) AND currency=$3
       ORDER BY user_id FOR UPDATE`, [sender, recipient, currency]);
    if (wallets.rowCount !== 2) throw Error('Missing or incompatible wallets');
    await client.query(
      `INSERT INTO settlements(payment_id,sender_id,recipient_id,amount,currency,fraud_score)
       VALUES ($1,$2,$3,$4,$5,$6)`, [id, sender, recipient, amount, currency, score]);
    // A nonnegative check constraint makes insufficient funds roll back the entire posting.
    await client.query('UPDATE wallets SET balance=balance-$1 WHERE user_id=$2', [amount, sender]);
    await client.query('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [amount, recipient]);
    await client.query("UPDATE ledger_entries SET status='settled' WHERE payment_id=$1", [id]);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Settlement rolled back', { id, error: err.message });
    return false;
  } finally {
    client.release();
  }
}

const healthCheck = async () => {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
};

/**
 * Close the connection pool.
 */
const close = async () => {
  await pool.end();
  logger.info('PostgreSQL pool closed');
};

module.exports = { settle, isPaymentId, healthCheck, close, pool };
