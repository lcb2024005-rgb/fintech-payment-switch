// Read-only, single-snapshot reconciliation. A system-wide balance sum alone
// cannot detect a payment posted twice: both the debit and credit still cancel.
const { createRequire } = require('node:module');
const gateway = createRequire(require.resolve('../gateway/package.json'));
const { Pool } = gateway('pg');

const { reconcile } = gateway('./src/services/reconcile');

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
