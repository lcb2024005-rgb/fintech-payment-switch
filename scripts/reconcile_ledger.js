// Read-only, single-snapshot reconciliation. A system-wide balance sum alone
// cannot detect a payment posted twice: both the debit and credit still cancel.
const { createRequire } = require('node:module');
const gateway = createRequire(require.resolve('../gateway/package.json'));
const { Pool } = gateway('pg');

async function reconcile(db) {
  const { rows } = await db.query(`
    WITH movements AS (
      SELECT recipient_id AS user_id, currency, amount FROM ledger_entries
        WHERE type='topup' AND status='completed'
      UNION ALL SELECT sender_id,currency,-amount FROM settlements
      UNION ALL SELECT recipient_id,currency,amount FROM settlements
    ), expected AS (
      SELECT user_id,currency,SUM(amount) AS balance FROM movements GROUP BY user_id,currency
    ), anomalies AS (
      SELECT 'wallet balance mismatch' AS issue, COALESCE(w.user_id,e.user_id) AS id,
        w.balance AS actual, COALESCE(e.balance,0) AS expected
      FROM wallets w FULL JOIN expected e USING(user_id,currency)
      WHERE w.balance IS DISTINCT FROM COALESCE(e.balance,0)
      UNION ALL
      SELECT 'settlement mismatch', COALESCE(s.payment_id,l.payment_id),s.amount,l.amount
      FROM settlements s FULL JOIN ledger_entries l USING(payment_id)
      WHERE (s.payment_id IS NOT NULL AND (
          l.type IS DISTINCT FROM 'payment' OR l.status IS DISTINCT FROM 'settled'
          OR (s.sender_id,s.recipient_id,s.amount,s.currency,s.fraud_score)
             IS DISTINCT FROM (l.sender_id,l.recipient_id,l.amount,l.currency,l.fraud_score)
          OR l.stripe_payment_intent_id IS NULL OR l.fraud_score IS NULL))
         OR (l.status='settled' AND s.payment_id IS NULL)
      UNION ALL
      SELECT 'legacy or unsupported entry',payment_id,NULL,NULL FROM ledger_entries
      WHERE (type='payment' AND metadata->>'flow' IS DISTINCT FROM 'v2')
         OR type NOT IN ('payment','topup')
      UNION ALL
      SELECT 'stalled payment',payment_id,NULL,NULL FROM ledger_entries
      WHERE type='payment' AND status IN ('pending','approved','processing','completed')
        AND created_at<NOW()-INTERVAL '15 minutes'
      UNION ALL
      SELECT 'failed outbox event',id,NULL,NULL FROM outbox_events WHERE status='failed'
      UNION ALL
      SELECT 'missing wallet',u.id,NULL,NULL FROM users u LEFT JOIN wallets w ON w.user_id=u.id
      WHERE w.id IS NULL
    ) SELECT *,COUNT(*) OVER() AS issue_count FROM anomalies ORDER BY issue,id LIMIT 100`);
  return rows;
}

if (require.main === module) {
  if (!process.env.DATABASE_URL) throw Error('Set DATABASE_URL for the database to inspect');
  const pool = new Pool({connectionString:process.env.DATABASE_URL});
  reconcile(pool).then(rows => {
    if (rows.length) {
      console.error(rows[0].issue_count + ' anomalies (showing up to 100):');
      console.table(rows);
      process.exitCode = 1;
    } else {
      console.log('Wallet balances match recorded top-ups and settlements. No flagged entries.');
    }
  }).catch(err => {
    console.error(err.message);
    process.exitCode = 2;
  }).finally(() => pool.end());
}

module.exports = { reconcile };
