// Compare Stripe test records with the ledger. Exits 1 when they differ.
// Usage: node scripts/reconcile_provider.js [hours, default 48]
const gateway = require('node:module').createRequire(require.resolve('../gateway/package.json'));
const hours = Number(process.argv[2] ?? 48);
if (!process.env.DATABASE_URL || !(hours > 0 && hours <= 24 * 90)) {
  console.error('Set DATABASE_URL and choose between 1 and 2160 hours');
  process.exit(2);
}
const { reconcileProvider } = gateway('./src/services/providerReconcile');
const { pool } = gateway('./src/config/database');
reconcileProvider({ from: new Date(Date.now() - hours * 3600000) }).then(({ checked, findings }) => {
  console.log('Checked', checked);
  if (findings.length) {
    console.table(findings);
    process.exitCode = 1;
  } else console.log('Every provider record in this window matches the ledger.');
}).catch(err => {
  console.error(err.message);
  process.exitCode = 2;
}).finally(() => pool.end());
