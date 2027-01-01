// Reproduce the provider review queue on disposable PostgreSQL, without provider calls.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const gateway = createRequire(require.resolve('../../gateway/package.json'));
const { Client } = gateway('pg');
const { list, find, lock, pageSize } = gateway('./src/services/reviewQueries');
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL to disposable PostgreSQL');
const db = new Client({ connectionString:process.env.TEST_DATABASE_URL });
const schema = 'review_plan_' + randomUUID().replaceAll('-','');
const reviewer = randomUUID();
const id = n => '00000000-0000-0000-0000-' + n.toString(16).padStart(12,'0');
const migrate = name => db.query(readFileSync(path.resolve(__dirname,'../../scripts',name),'utf8'));

async function seed() {
  await migrate('init.sql');
  await migrate('migrations/003_operations.sql');
  const payer = randomUUID(), recipient = randomUUID();
  for (const user of [payer,recipient,reviewer]) {
    await db.query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'unused')",[user,user+'@example.test']);
  }
  // Historical transfers predate the lifecycle triggers. The last row is a refund
  // against payment 1. Use matching UUID suffixes so expected page order is fixed.
  await db.query(`INSERT INTO ledger_entries(payment_id,type,sender_id,recipient_id,amount,status,
      metadata,fraud_score,stripe_payment_intent_id)
    SELECT lpad(to_hex(n),32,'0')::uuid,'payment',$1,$2,1,
      CASE WHEN n<=90000 THEN 'settled' ELSE 'approved' END,
      '{"flow":"v2","provider":"stripe-test"}',0.1,CASE WHEN n<=90000 THEN 'pi_'||n END
    FROM generate_series(1,99999) n`,[payer,recipient]);
  await db.query(`INSERT INTO ledger_entries(payment_id,type,sender_id,recipient_id,amount,status,
      metadata,original_payment_id) VALUES($1,'refund',$2,$3,1,'approved',
      '{"flow":"v2","provider":"stripe-test"}',$4)`,[id(100000),recipient,payer,id(1)]);
  await db.query(`INSERT INTO outbox_events(id,event_type,payload,status)
    SELECT payment_id,CASE WHEN type='payment' THEN 'charge' ELSE 'refund' END,
      jsonb_build_object('paymentId',payment_id),
      CASE WHEN status='settled' THEN 'processed' WHEN payment_id>$1 THEN 'failed' ELSE 'pending' END
    FROM ledger_entries`,[id(99940)]);
  await migrate('migrations/004_recovery.sql');
  await db.query('INSERT INTO payment_reviewers(user_id) VALUES($1)',[reviewer]);
  for (const table of ['outbox_events','ledger_entries','payment_reviewers','users']) {
    await db.query('VACUUM (ANALYZE) '+table);
  }
}

async function measure(label, statement, args) {
  const { rows } = await db.query(statement,args);
  const result = await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+statement,args);
  const plan = result.rows[0]['QUERY PLAN'][0];
  const scans = [];
  function visit(node) {
    if (node['Index Name'] || node['Node Type']==='Seq Scan') {
      scans.push([node['Index Name'] || node['Relation Name'], node['Actual Rows'], node['Actual Loops']]);
    }
    for (const child of node.Plans || []) visit(child);
  }
  visit(plan.Plan);
  console.log(JSON.stringify({label,rows:rows.length,ms:plan['Execution Time'],
    sharedBlocks:plan.Plan['Shared Hit Blocks']+plan.Plan['Shared Read Blocks'],scans}));
  return rows;
}

async function run() {
  await db.connect();
  try {
    console.log('PostgreSQL', (await db.query('SHOW server_version')).rows[0].server_version);
    await db.query('CREATE SCHEMA '+schema);
    try {
      await db.query('SET search_path TO '+schema);
      await seed();
      const first = await measure('first page',list,[reviewer,null]);
      assert.equal(first.length,pageSize+1);
      const last = await measure('last page',list,[reviewer,first[pageSize-1].jobId]);
      assert.equal(first[pageSize].jobId,last[0].jobId);
      assert.deepEqual([...first.slice(0,pageSize),...last].map(r=>r.jobId),
        Array.from({length:60},(_,i)=>id(99941+i)));
      for (const [n,type] of [[99941,'charge'],[100000,'refund']]) {
        for (const [label,sql] of [[type,find],[type+' locked',lock]]) {
          const cases = await measure(label,sql,[reviewer,id(n),type]);
          assert.deepEqual(cases.map(r=>r.payment_id),[id(n)]);
        }
      }
    } finally {
      await db.query('DROP SCHEMA '+schema+' CASCADE');
    }
  } finally {
    await db.end();
  }
}

run().catch(err=>{ console.error(err.message); process.exitCode=1; });
