const { randomUUID } = require('node:crypto');
const { query } = require('../config/database');
const { transact } = require('../middleware/idempotency');
const { validId, cents, decimal, available } = require('../utils/money');
const config = require('../config');

const getBalance = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const walletId = req.params.id;
    if (!validId(walletId)) return res.status(400).json({ error: 'Invalid wallet ID' });

    const result = await query(
      `SELECT id, user_id, balance, currency, updated_at, ${available} AS available FROM wallets w WHERE (id = $1 OR user_id = $1) AND user_id = $2`,
      [walletId, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: 'Not Found',
        message: 'Wallet not found or access denied.',
      });
    }

    const wallet = result.rows[0];

    res.json({
      wallet: {
        id: wallet.id,
        userId: wallet.user_id,
        balance: Number(wallet.balance),
        availableBalance: Number(wallet.available),
        topUpEnabled: ['development', 'test'].includes(config.env),
        operator: req.user.is_operator === true,
        provider: config.provider,
        currency: wallet.currency,
        updatedAt: wallet.updated_at,
      },
    });
  } catch (err) {
    next(err);
  }
};

async function topUp(req, res, next) {
  if (!['development', 'test'].includes(config.env)) {
    return res.status(403).json({ error: 'Simulated top-ups are disabled' });
  }
  const units = cents(req.body?.amount);
  const walletId = req.params.id;
  const userId = req.user.id;
  if (!validId(walletId) || !units || units > 10000000 || (req.body.currency ?? 'USD') !== 'USD') {
    return res.status(400).json({ error: 'Invalid wallet or USD top-up (maximum $100,000)' });
  }
  // A wallet can be addressed by its user ID or wallet ID. Both aliases share a key.
  if (walletId.toLowerCase() !== userId) {
    try {
      const owned = await query('SELECT 1 FROM wallets WHERE id=$1 AND user_id=$2', [walletId, userId]);
      if (!owned.rowCount) return res.status(404).json({ error: 'Wallet not found' });
    } catch (err) {
      return next(err);
    }
  }
  return transact(req, res, next, 'topup', async (client, key) => {
    const updated = await client.query(
      `UPDATE wallets SET balance=balance+$1 WHERE (id=$2 OR user_id=$2) AND user_id=$3
       AND currency='USD' RETURNING balance`, [decimal(units), walletId, userId]);
    if (!updated.rowCount) return { status: 404, body: { error: 'Wallet not found' } };
    await client.query(
      `INSERT INTO ledger_entries(payment_id,recipient_id,amount,currency,type,status,idempotency_key,description)
       VALUES ($1,$2,$3,'USD','topup','completed',$4,'Simulated wallet top-up')`,
      [randomUUID(), userId, decimal(units), key]);
    return { status: 200, body: {
      message: 'Wallet topped up successfully',
      wallet: { userId, amountAdded: units / 100, newBalance: Number(updated.rows[0].balance), currency: 'USD' },
    } };
  });
}

async function getStatement(req, res, next) {
  const { id } = req.params;
  const { before, limit = '20' } = req.query;
  if (!validId(id) || (before !== undefined && !validId(before)) ||
      typeof limit !== 'string' || !/^(?:[1-9][0-9]?|100)$/.test(limit)) {
    return res.status(400).json({ error: 'Invalid wallet, cursor or limit' });
  }
  try {
    const owned = await query('SELECT 1 FROM wallets WHERE user_id=$1 AND (id=$2 OR user_id=$2)',
      [req.user.id, id]);
    if (!owned.rowCount) return res.status(404).json({ error: 'Wallet not found' });
    // Keep the cursor comparison in PostgreSQL to preserve timestamp precision.
    const { rows } = await query(
      `SELECT a.payment_id AS "paymentId", p.type, a.amount, a.currency, a.posted_at AS "postedAt"
       FROM account_postings a JOIN ledger_entries p USING(payment_id)
       WHERE a.user_id=$1 AND ($2::uuid IS NULL OR (a.posted_at,a.payment_id) < (
         SELECT posted_at,payment_id FROM account_postings WHERE user_id=$1 AND payment_id=$2
       ))
       ORDER BY a.posted_at DESC,a.payment_id DESC LIMIT $3`, [req.user.id, before, Number(limit)+1]);
    const more = rows.length > Number(limit);
    if (more) rows.pop();
    return res.json({ entries: rows, next: more ? rows.at(-1).paymentId : null });
  } catch (err) {
    return next(err);
  }
}

// Use posting timestamps, not request timestamps or the current history page.
// A provider acknowledgement alone is not a movement of wallet funds.
async function cashFlow(req, res, next) {
  try {
    const { rows } = await query(
      `WITH bounds AS (
         SELECT ((now() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC' AS since
       ), movements AS (
         SELECT settled_at AS posted, recipient_id = $1 AS incoming, amount
         FROM settlements, bounds
         WHERE (sender_id = $1 OR recipient_id = $1) AND settled_at >= since
         UNION ALL
         SELECT created_at, true, amount FROM ledger_entries, bounds
         WHERE recipient_id = $1 AND type = 'topup' AND status = 'completed' AND created_at >= since
       )
       SELECT to_char(posted AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
              COALESCE(SUM(amount) FILTER (WHERE incoming), 0) AS incoming,
              COALESCE(SUM(amount) FILTER (WHERE NOT incoming), 0) AS outgoing
       FROM movements GROUP BY day ORDER BY day`, [req.user.id]);
    res.json({ days: rows });
  } catch (err) {
    next(err);
  }
}

module.exports = { getBalance, topUp, getStatement, cashFlow };
