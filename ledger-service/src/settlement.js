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

// Inserting receipts posts both legs through the statement trigger. Apply
// their net change once per locked wallet, even for opposing payments.
async function applyPostings(client, ids, walletCount) {
  const result = await client.query(
    `UPDATE wallets w SET balance=w.balance+d.change FROM (
       SELECT user_id,sum(amount) AS change FROM journal_postings
       WHERE payment_id=ANY($1::uuid[]) GROUP BY user_id
     ) d WHERE w.user_id=d.user_id`, [ids]);
  if (result.rowCount !== walletCount) throw Error('Missing settlement postings');
  await client.query("UPDATE ledger_entries SET status='settled' WHERE payment_id=ANY($1::uuid[])", [ids]);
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
    await applyPostings(client, [id], 2);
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

// Post several payments with one commit. Returns the IDs that this call settled.
// Holding locks for a batch is safe because every writer takes payment rows
// first and then wallets in user order. Skip rows that are not ready to post
// without locking them, so this cannot hold a payment the fraud worker needs.
async function settleMany(ids) {
  const posted = new Set();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT payment_id,sender_id,recipient_id FROM ledger_entries
       WHERE payment_id=ANY($1::uuid[]) AND type='payment' AND status='completed' AND metadata->>'flow'='v2'
         AND sender_id<>recipient_id AND currency='USD'
         AND stripe_payment_intent_id IS NOT NULL AND fraud_score IS NOT NULL
       ORDER BY payment_id FOR UPDATE`, [ids]);
    const users = [...new Set(rows.flatMap(row => [row.sender_id, row.recipient_id]))];
    const wallets = await client.query(
      "SELECT user_id FROM wallets WHERE user_id=ANY($1::uuid[]) AND currency='USD' ORDER BY user_id FOR UPDATE", [users]);
    const present = new Set(wallets.rows.map(row => row.user_id));
    const payments = rows.filter(row => present.has(row.sender_id) && present.has(row.recipient_id));
    const ready = payments.map(row => row.payment_id);
    if (ready.length) {
      // Each payment ID can produce only one receipt and one journal entry.
      await client.query(
        `INSERT INTO settlements(payment_id,sender_id,recipient_id,amount,currency,fraud_score)
         SELECT payment_id,sender_id,recipient_id,amount,currency,fraud_score FROM ledger_entries
         WHERE payment_id=ANY($1::uuid[])`, [ready]);
      const affected = new Set(payments.flatMap(row => [row.sender_id, row.recipient_id]));
      await applyPostings(client, ready, affected.size);
    }
    await client.query('COMMIT');
    for (const id of ready) posted.add(id);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    // The caller retries each payment alone, so one bad row cannot hold up the rest.
    logger.warn('Settlement batch rolled back', { size: ids.length, error: err.message });
  } finally {
    client.release();
  }
  return posted;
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

module.exports = { settle, settleMany, isPaymentId, healthCheck, close, pool };
