// Explicit local fixtures only. Each new wallet has a matching opening entry.
const { createRequire } = require('node:module');
const gateway = createRequire(require.resolve('../gateway/package.json'));
const { Pool } = gateway('pg');
const bcrypt = gateway('bcryptjs');

if (!['development', 'test'].includes(process.env.NODE_ENV || 'development') ||
    !process.env.DATABASE_URL || !['localhost','127.0.0.1','[::1]'].includes(new URL(process.env.DATABASE_URL).hostname)) {
  throw Error('Seeding requires a local development/test DATABASE_URL');
}
const pool = new Pool({connectionString:process.env.DATABASE_URL});
async function seed() {
  const password = await bcrypt.hash('password123',12);
  for (const name of ['alice','bob','charlie']) {
    const result = await pool.query(
      `WITH added AS (
         INSERT INTO users(email,password_hash) VALUES($1,$2)
         ON CONFLICT(email) DO NOTHING RETURNING id
       ), funded AS (
         INSERT INTO wallets(user_id,balance) SELECT id,10000 FROM added RETURNING user_id,balance
       ) INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status,description)
         SELECT gen_random_uuid(),user_id,balance,'topup','completed','Demo opening balance'
         FROM funded RETURNING recipient_id`, [name+'@fintech.test',password]);
    console.log(name, result.rows[0]?.recipient_id || 'already registered');
  }
}

seed().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
}).finally(() => pool.end());
