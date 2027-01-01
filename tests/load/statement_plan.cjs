// Run with TEST_DATABASE_URL pointing to disposable PostgreSQL. No Redis or provider.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '../..');
const gateway = createRequire(path.join(root, 'gateway/package.json'));
const { Client } = gateway('pg');
const { statementSql } = gateway('./src/services/statement');
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL to a disposable database');
const db = new Client({ connectionString: process.env.TEST_DATABASE_URL });
const schema = 'statement_plan_' + randomUUID().replaceAll('-', '');
const owner = randomUUID(), peer = randomUUID();
const migrate = file => db.query(readFileSync(path.join(root, 'scripts', file), 'utf8'));

// The synthetic payment UUID sorts like its row number. Groups of 25 share
// a timestamp. This makes the expected order independent of the SQL under test.
const id = n => '00000000-0000-0000-0000-' + n.toString(16).padStart(12, '0');
async function seed() {
  await migrate('init.sql');
  await migrate('migrations/003_operations.sql');
  await db.query("INSERT INTO users(id,email,password_hash) VALUES($1,'a@test.invalid','x'),($2,'b@test.invalid','x')",[owner,peer]);
  await db.query('INSERT INTO wallets(user_id) VALUES($1),($2)',[owner,peer]);
  await db.query(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,status,created_at)
    SELECT lpad(to_hex(i),32,'0')::uuid,
           CASE WHEN i%10=0 THEN NULL WHEN i%2=0 THEN $1::uuid ELSE $2::uuid END,
           CASE WHEN i%10=0 OR i%2=1 THEN $1::uuid ELSE $2::uuid END,
           1.00, CASE WHEN i%10=0 THEN 'topup' ELSE 'payment' END,
           CASE WHEN i%10=0 THEN 'completed' ELSE 'settled' END,
           timestamptz '2026-01-01 00:00:00+00' + (i/25)*interval '1 second'
    FROM generate_series(1,100000) i`,[owner,peer]);
  await db.query(`INSERT INTO settlements(payment_id,sender_id,recipient_id,amount,settled_at)
    SELECT payment_id,sender_id,recipient_id,amount,created_at FROM ledger_entries WHERE type='payment'`);
  await migrate('migrations/004_recovery.sql');
  await db.query('ANALYZE settlements; ANALYZE ledger_entries');
}

async function measure(start) {
  const params = [owner, start === 100000 ? null : id(start+1), 21];
  const result = await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + statementSql,params);
  const plan = result.rows[0]['QUERY PLAN'][0];
  const { rows } = await db.query(statementSql,params);
  assert.equal(rows.length,21);
  rows.forEach((row,index) => {
    const n = start-index;
    assert.equal(row.paymentId,id(n));
    assert.equal(row.type,n%10 === 0 ? 'topup' : 'payment');
    assert.equal(row.amount,n%10 === 0 || n%2 === 1 ? '1.00' : '-1.00');
  });
  const scans = [];
  function visit(node) {
    if (node['Index Name'] || node['Node Type'] === 'Seq Scan') {
      scans.push({source:node['Index Name'] || node['Relation Name'], rows:node['Actual Rows'], loops:node['Actual Loops']});
    }
    for (const child of node.Plans || []) visit(child);
  }
  visit(plan.Plan);
  console.log({offsetFromNewest:100000-start, executionMs:plan['Execution Time'],
    sharedBlocks:plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'], scans});
}

async function run() {
  await db.connect();
  try {
    console.log('PostgreSQL', (await db.query('SHOW server_version')).rows[0].server_version);
    await db.query('CREATE SCHEMA '+schema);
    try {
      await db.query('SET search_path TO '+schema+',public');
      await seed();
      await measure(100000);
      await measure(10000);
    } finally {
      await db.query('ROLLBACK');
      await db.query('DROP SCHEMA '+schema+' CASCADE');
    }
  } finally {
    await db.end();
  }
}

run().catch(err => { console.error(err.message); process.exitCode = 1; });
