// Exercise the populated upgrade separately from the fresh-schema payment tests.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const gateway = require('node:module').createRequire(require.resolve('../../gateway/package.json'));
const { Client } = gateway('pg');
const { reconcile } = require('../../scripts/reconcile_ledger');
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL');
const db = new Client({ connectionString: process.env.TEST_DATABASE_URL });
const schema = 'journal_' + randomUUID().replaceAll('-', '');
const source = name => readFileSync(path.join(__dirname, '../../scripts', name), 'utf8').replaceAll('\r\n','\n');
const migration = source('migrations/007_journal.sql');
const [payer, merchant, empty] = [randomUUID(), randomUUID(), randomUUID()];
const rows = async (sql, ...args) => (await db.query(sql, args)).rows;

before(async () => {
  await db.connect();
  await db.query('CREATE SCHEMA ' + schema);
  await db.query('SET search_path TO ' + schema + ',public');
  const init = source('init.sql');
  assert.ok(init.endsWith(migration), 'fresh schema must include the exact journal migration');
  await db.query(init.slice(0, -migration.length));
  await db.query(source('migrations/003_operations.sql'));
  await rows(`INSERT INTO users(id,email,password_hash)
    SELECT id,id::text||'@example.test','unused' FROM unnest($1::uuid[]) id`, [payer, merchant, empty]);
  await rows('INSERT INTO wallets(user_id,balance) VALUES ($1,7.66),($2,2.34),($3,0)', payer, merchant, empty);
  await rows(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
    VALUES(gen_random_uuid(),$1,10,'topup','completed')`, payer);
  await rows(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,status,metadata,
    stripe_payment_intent_id,fraud_score) VALUES(gen_random_uuid(),$1,$2,2.34,'payment','settled',
    '{"flow":"v2","provider":"simulated"}','sim_paid',0.1)`, payer, merchant);
  await db.query(`INSERT INTO settlements(payment_id,sender_id,recipient_id,amount,fraud_score)
    SELECT payment_id,sender_id,recipient_id,amount,fraud_score FROM ledger_entries WHERE type='payment'`);
  for (const file of ['004_recovery.sql','005_chargebacks.sql','006_service_roles.sql']) {
    await db.query(source('migrations/' + file));
  }
  await db.query(migration);
});
after(async () => {
  await db.query('ROLLBACK');
  await db.query('DROP SCHEMA ' + schema + ' CASCADE');
  await db.end();
});

test('upgrade checkpoints nonzero balances once and preserves old receipts', async () => {
  const snapshot = () => rows('SELECT * FROM journal_postings ORDER BY entry_id,amount');
  const baseline = await snapshot();
  assert.equal(baseline.length, 4);
  assert.ok(baseline.every(p => p.payment_id === null));
  assert.deepEqual(baseline.map(p => p.amount).sort(), ['-2.34','-7.66','2.34','7.66']);
  assert.equal((await rows('SELECT * FROM settlements')).length, 1);
  assert.deepEqual(await reconcile(db), []);
  await db.query(migration);
  assert.deepEqual(await snapshot(), baseline);
  for (const role of ['switch_gateway','switch_ledger']) {
    await db.query('SET ROLE ' + role);
    try {
      assert.deepEqual(await snapshot(), baseline);
      await assert.rejects(db.query('INSERT INTO journal_entries DEFAULT VALUES'), { code:'42501' });
    } finally {
      await db.query('RESET ROLE');
    }
  }
});

test('commit rejects empty, one-sided, unequal and self-canceling entries', async () => {
  const [{ id: a }] = await rows('SELECT id FROM ledger_accounts WHERE user_id=$1', payer);
  const [{ id: b }] = await rows('SELECT id FROM ledger_accounts WHERE user_id=$1', merchant);
  for (const legs of [[], [[a,-5]], [[a,-5],[b,4.99]], [[a,-5],[a,5]]]) {
    await db.query('BEGIN');
    const [{ id }] = await rows('INSERT INTO journal_entries(opening_user_id) VALUES ($1) RETURNING id', empty);
    for (const [account, amount] of legs) {
      await rows('INSERT INTO postings(entry_id,account_id,amount) VALUES ($1,$2,$3)', id, account, amount);
    }
    await assert.rejects(db.query('COMMIT'), { code:'23514', message:/Unbalanced journal entry/ });
    assert.equal((await rows('SELECT * FROM journal_entries WHERE id=$1', id)).length, 0);
    assert.equal((await rows('SELECT * FROM postings WHERE entry_id=$1', id)).length, 0);
  }
});

test('journal mappings, headers and legs cannot be edited, erased or extended', async () => {
  for (const [table, field] of [['ledger_accounts','user_id'],['journal_entries','posted_at'],['postings','amount']]) {
    for (const sql of [`UPDATE ${table} SET ${field}=${field}`, 'DELETE FROM '+table, 'TRUNCATE '+table+' CASCADE']) {
      await assert.rejects(db.query(sql), { code:'23514', message:/append only/ });
    }
  }
  await assert.rejects(db.query(`INSERT INTO postings(entry_id,account_id,amount)
    SELECT entry_id,account_id,1 FROM postings LIMIT 1`), { code:'23505' });
  await assert.rejects(rows('INSERT INTO journal_entries(opening_user_id) VALUES ($1)', payer), { code:'23505' });
});

test('after cutover a top-up adds to the opening and rerunning cannot hide cache drift', async () => {
  await db.query('BEGIN');
  await db.query('SET LOCAL ROLE switch_gateway');
  await rows(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
    VALUES(gen_random_uuid(),$1,1.01,'topup','completed')`, payer);
  await rows('UPDATE wallets SET balance=balance+1.01 WHERE user_id=$1', payer);
  await db.query('COMMIT');
  assert.deepEqual(await reconcile(db), []);
  await rows('UPDATE wallets SET balance=0.01 WHERE user_id=$1', empty);
  await db.query(migration);
  assert.deepEqual(await reconcile(db), [
    { issue:'wallet balance mismatch', id:empty, actual:'0.01', expected:'0', issue_count:'1' },
  ]);
});

test('reconciliation flags a movement whose journal entry is missing or differs', async () => {
  await db.query('UPDATE wallets SET balance=0 WHERE user_id=$1', [empty]);
  await db.query('BEGIN');
  try {
    // A data-only restore can load receipts without firing the triggers. The
    // cached balances then still agree with the incomplete journal.
    await db.query('SET LOCAL session_replication_role=replica');
    const [{ payment_id: lost }] = await rows(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status,created_at)
      VALUES(gen_random_uuid(),$1,3,'topup','completed',clock_timestamp()) RETURNING payment_id`, payer);
    const [{ payment_id: changed }] = await rows(`UPDATE ledger_entries SET amount=1.02
      WHERE type='topup' AND amount=1.01 RETURNING payment_id`);
    const found = (await reconcile(db)).map(({ issue, id, actual, expected }) => ({ issue, id, actual, expected }));
    assert.deepEqual(found.sort((a, b) => a.expected - b.expected), [
      { issue:'journal mismatch', id:changed, actual:'1.01', expected:'1.02' },
      { issue:'journal mismatch', id:lost, actual:null, expected:'3.00' },
    ]);
  } finally {
    await db.query('ROLLBACK');
  }
  assert.deepEqual(await reconcile(db), []);
});
