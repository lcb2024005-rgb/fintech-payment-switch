// Reproduce the complete reconciliation query on a disposable PostgreSQL schema.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const gateway = createRequire(require.resolve('../../gateway/package.json'));
const { Client } = gateway('pg');
const { reconcile } = gateway('./src/services/reconcile');
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL to disposable PostgreSQL');
const db = new Client({connectionString:process.env.TEST_DATABASE_URL});
const schema = 'audit_plan_'+randomUUID().replaceAll('-','');
const settled = 32768, open = 8192;

async function seed() {
  for (const file of ['init.sql','migrations/003_operations.sql','migrations/004_recovery.sql', 'migrations/005_chargebacks.sql']) {
    await db.query(readFileSync(path.resolve(__dirname,'../../scripts',file),'utf8'));
  }
  // Use the normal lifecycle triggers. Half of the open work still needs approval.
  const payer=randomUUID(), payee=randomUUID();
  for (const id of [payer,payee]) {
    await db.query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'unused')",[id,id+'@example.test']);
  }
  await db.query('INSERT INTO wallets(user_id,balance) VALUES($1,$3),($2,$4)',[payer,payee,open,settled]);
  await db.query(`INSERT INTO ledger_entries(payment_id,type,status,recipient_id,amount)
    VALUES(gen_random_uuid(),'topup','completed',$1,$2)`,[payer,settled+open]);
  await db.query('CREATE TEMP TABLE sample AS SELECT n,gen_random_uuid() AS payment_id FROM generate_series(1,$1::int) n',[settled+open]);
  await db.query(`INSERT INTO ledger_entries(payment_id,type,status,sender_id,recipient_id,amount,metadata)
    SELECT payment_id,'payment','pending',$1,$2,1,'{"flow":"v2","provider":"simulated"}' FROM sample`,[payer,payee]);
  await db.query(`UPDATE ledger_entries l SET status='approved',fraud_score=0.25 FROM sample s
    WHERE s.payment_id=l.payment_id AND s.n<=$1`,[settled+open/2]);
  await db.query(`UPDATE ledger_entries l SET status='completed',stripe_payment_intent_id='sim_'||s.payment_id
    FROM sample s WHERE s.payment_id=l.payment_id AND s.n<=$1`,[settled]);
  await db.query(`INSERT INTO settlements(payment_id,sender_id,recipient_id,amount,currency,fraud_score)
    SELECT payment_id,sender_id,recipient_id,amount,currency,fraud_score FROM ledger_entries
    WHERE type='payment' AND status='completed'`);
  await db.query("UPDATE ledger_entries SET status='settled' WHERE type='payment' AND status='completed'");
  await db.query(`INSERT INTO outbox_events(event_type,payload,status)
    SELECT CASE e.status WHEN 'pending' THEN 'fraud_check' WHEN 'approved' THEN 'charge' ELSE 'settlement' END,
      jsonb_build_object('paymentId',e.payment_id),CASE WHEN l.status=e.status THEN 'pending' ELSE 'processed' END
    FROM payment_events e JOIN ledger_entries l USING(payment_id) WHERE e.status<>'settled'`);
  for (const table of ['users','wallets','ledger_entries','payment_events','settlements','outbox_events']) {
    await db.query('VACUUM (ANALYZE) '+table);
  }
}

function eventScan(plan) {
  if (plan['Relation Name']==='payment_events') return plan;
  for (const child of plan.Plans||[]) {
    const result=eventScan(child);
    if (result) return result;
  }
}

const blocks = plan=>plan['Shared Hit Blocks']+plan['Shared Read Blocks'];
async function measure() {
  // Run the actual gateway query, including the complete audit and result limit.
  const [row] = await reconcile({query:sql=>db.query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) '+sql)});
  const plan = row['QUERY PLAN'][0];
  assert.equal(plan.Plan['Actual Rows'],0);
  const scan = eventScan(plan.Plan);
  assert.ok(scan,'The query did not audit the event history');
  return {ms:plan['Execution Time'],sharedBlocks:blocks(plan.Plan),scan:scan['Node Type'],
    eventBlocks:blocks(scan),heapFetches:scan['Heap Fetches']??null};
}

async function compare() {
  const {rows:[{definition}]} = await db.query(
    "SELECT pg_get_indexdef('payment_events_order'::regclass) AS definition");
  assert.match(definition,/INCLUDE \(status, snapshot\)/);
  const original = 'CREATE INDEX payment_events_order ON payment_events(payment_id,sequence)';
  const times = {original:[],covering:[]};
  let last, indexBytes;
  // Balance the order across four pairs. Exclude builds and warm-up scans.
  for (const [i,code] of [...'ABBABAAB'].entries()) {
    const version = code==='A' ? 'original' : 'covering';
    if (version!==last) {
      await db.query('DROP INDEX '+schema+'.payment_events_order');
      await db.query(code==='A' ? original : definition);
      indexBytes = Number((await db.query("SELECT pg_relation_size('payment_events_order') AS bytes")).rows[0].bytes);
      await measure();
      last=version;
    }
    const stats = await measure();
    times[version].push(stats.ms);
    console.log(JSON.stringify({trial:i+1,version,indexBytes,...stats}));
  }
  for (const [version,values] of Object.entries(times)) {
    values.sort((a,b)=>a-b);
    console.log(version,'median ms',((values[1]+values[2])/2).toFixed(3));
  }
}

async function checkFindings() {
  await db.query('BEGIN');
  try {
    const {rows} = await db.query(`UPDATE outbox_events SET status='processed'
      WHERE id IN (SELECT id FROM outbox_events WHERE event_type='fraud_check'
        AND status='pending' ORDER BY id LIMIT 137)
      RETURNING payload->>'paymentId' AS id`);
    assert.equal(rows.length,137);
    const issues = await reconcile(db);
    assert.deepEqual(issues.map(row=>row.id),rows.map(row=>row.id).sort().slice(0,100));
    assert.ok(issues.every(row=>row.issue==='missing fraud_check job' && Number(row.issue_count)===137));
  } finally {
    await db.query('ROLLBACK');
  }
  assert.deepEqual(await reconcile(db),[]);
  console.log('Verified the first 100 of 137 missing jobs and a clean audit after rollback.');
}

async function run() {
  await db.connect();
  try {
    await db.query('CREATE SCHEMA '+schema);
    try {
      await db.query('SET search_path TO '+schema);
      await db.query("SET statement_timeout='90s'");
      console.log('PostgreSQL', (await db.query('SHOW server_version')).rows[0].server_version);
      await seed();
      const {rows:[counts]} = await db.query(`SELECT (SELECT count(*)::int FROM payment_events) AS events,
        (SELECT count(*)::int FROM outbox_events) AS jobs,
        (SELECT count(*)::int FROM outbox_events WHERE status='pending') AS due`);
      assert.deepEqual(counts,{events:settled*4+open*1.5,jobs:settled*3+open*1.5,due:open});
      console.log(JSON.stringify({settled,open,...counts}));
      await compare();
      await checkFindings();
    } finally {
      await db.query('ROLLBACK');
      await db.query('DROP SCHEMA '+schema+' CASCADE');
    }
  } finally {
    await db.end();
  }
}

run().catch(err=>{ console.error(err.message); process.exitCode=1; });
