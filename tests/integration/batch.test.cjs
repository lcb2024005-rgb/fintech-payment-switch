// Batched postings must leave the same ledger as posting each payment alone.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const gateway = require('node:module').createRequire(path.join(root, 'gateway/package.json'));
const schema = 'batch_' + randomUUID().replaceAll('-', '');
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL');
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER: 'simulated', LOG_LEVEL: 'error',
  DATABASE_URL: process.env.TEST_DATABASE_URL, PGOPTIONS: '-c search_path=' + schema + ',public' });
const { pool } = gateway('./src/config/database');
const ledger = require('../../ledger-service/src/settlement');
const { reconcile } = gateway('./src/services/reconcile');
const run = (sql, ...args) => pool.query(sql, args);

async function user(balance) {
  const id = randomUUID();
  await run("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'na')", id, id + '@test.test');
  await run('INSERT INTO wallets(user_id,balance) VALUES ($1,$2)', id, balance);
  await run(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
    VALUES(gen_random_uuid(),$1,$2,'topup','completed')`, id, balance);
  return id;
}
async function payment(from, to, amount, state = 'completed') {
  const id = randomUUID();
  await run(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,metadata)
    VALUES ($1,$2,$3,$4,'payment','{"flow":"v2","provider":"simulated"}')`, id, from, to, amount);
  if (state === 'pending') return id;
  await run("UPDATE ledger_entries SET status='approved',fraud_score=0.1 WHERE payment_id=$1", id);
  if (state === 'completed') {
    await run("UPDATE ledger_entries SET status='completed',stripe_payment_intent_id=$2 WHERE payment_id=$1", id, 'sim_' + id);
  }
  return id;
}
const balance = async id => (await run('SELECT balance FROM wallets WHERE user_id=$1', id)).rows[0].balance;

before(async () => {
  await run('CREATE SCHEMA ' + schema);
  for (const file of ['init.sql', 'migrations/003_operations.sql', 'migrations/004_recovery.sql', 'migrations/005_chargebacks.sql']) {
    await run(readFileSync(path.join(root, 'scripts', file), 'utf8'));
  }
});
after(async () => {
  await run('DROP SCHEMA ' + schema + ' CASCADE');
  await Promise.all([pool.end(), ledger.close()]);
});

test('a batch nets shared wallets, skips unready payments and never posts twice', async () => {
  const [a, b, c] = [await user(100), await user(100), await user(100)];
  const ready = [await payment(a, b, 10.01), await payment(a, c, 20), await payment(b, a, 5), await payment(c, b, 0.5)];
  const waiting = [await payment(a, b, 1, 'pending'), await payment(a, b, 1, 'approved')];
  const posted = await ledger.settleMany([...ready, ...waiting, randomUUID()]);
  assert.deepEqual([...posted].sort(), [...ready].sort());
  assert.deepEqual([await balance(a), await balance(b), await balance(c)], ['74.99', '105.51', '119.50']);
  assert.equal((await ledger.settleMany(ready)).size, 0);
  assert.deepEqual([await balance(a), await balance(b), await balance(c)], ['74.99', '105.51', '119.50']);
  const issues = (await reconcile(pool)).filter(row => !row.issue.startsWith('missing '));
  assert.deepEqual(issues, []);
});

test('overlapping batches and single postings settle each payment once without deadlock', { timeout: 30000 }, async () => {
  const users = await Promise.all(Array.from({ length: 6 }, () => user(1000)));
  const ids = [];
  for (let i = 0; i < 60; i++) ids.push(await payment(users[i % 6], users[(i * 5 + 1) % 6 === i % 6 ? (i + 1) % 6 : (i * 5 + 1) % 6], 1));
  const results = await Promise.all([ledger.settleMany(ids), ledger.settleMany([...ids].reverse()),
    ledger.settleMany(ids.slice(30)), ...ids.slice(0, 6).map(id => ledger.settle({ payment_id: id }))]);
  const counted = results.slice(0, 3).flatMap(set => [...set]);
  assert.equal(new Set(counted).size, counted.length);
  const { rows } = await run('SELECT count(*)::int AS n FROM settlements WHERE payment_id=ANY($1)', ids);
  assert.equal(rows[0].n, 60);
  const pairs = await run(`SELECT payment_id FROM journal_postings WHERE payment_id=ANY($1)
    GROUP BY payment_id HAVING count(DISTINCT entry_id)=1 AND count(*)=2 AND sum(amount)=0`, ids);
  assert.equal(pairs.rowCount, ids.length);
  const total = await run('SELECT sum(balance) AS total FROM wallets WHERE user_id=ANY($1)', users);
  assert.equal(total.rows[0].total, '6000.00');
});

test('one refused posting rolls back the batch, then the rest settle alone', async () => {
  const [a, b, poor] = [await user(50), await user(50), await user(1)];
  const good = await payment(a, b, 10), bad = await payment(poor, b, 5);
  assert.equal((await ledger.settleMany([good, bad])).size, 0);
  assert.equal((await run('SELECT * FROM journal_entries WHERE payment_id=ANY($1)', [good, bad])).rowCount, 0);
  assert.equal((await run('SELECT * FROM settlements WHERE payment_id=ANY($1)', [good, bad])).rowCount, 0);
  assert.equal(await balance(a), '50.00');
  assert.equal(await ledger.settle({ payment_id: good }), true);
  assert.equal(await ledger.settle({ payment_id: bad }), false);
  assert.equal((await run('SELECT * FROM journal_entries WHERE payment_id=$1', bad)).rowCount, 0);
  assert.deepEqual([await balance(a), await balance(b), await balance(poor)], ['40.00', '60.00', '1.00']);
});
