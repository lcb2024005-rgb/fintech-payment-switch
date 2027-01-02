// Synthetic, schema-scoped recovery exercise. Never reads an existing backup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const gateway = require('node:module').createRequire(require.resolve('../../gateway/package.json'));

if (!URL.canParse(process.env.TEST_DATABASE_URL)) throw Error('Set TEST_DATABASE_URL to a disposable PostgreSQL URL');
const url = new URL(process.env.TEST_DATABASE_URL);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost','127.0.0.1'].includes(url.hostname)
    || !/^\/[\w-]+$/.test(url.pathname) || url.search || url.hash) {
  throw Error('Use a disposable local PostgreSQL test database with a plain connection URL');
}
const schema = 'restore_' + randomUUID().replaceAll('-','');
const source = schema + '_source';
Object.assign(process.env, {
  NODE_ENV:'test', PAYMENT_PROVIDER:'simulated', JWT_SECRET:randomUUID(), STRIPE_SECRET_KEY:'sk_test_offline',
  DATABASE_URL:url.href, PGOPTIONS:'-c search_path='+schema+',public', LEDGER_STREAM_NAME:schema+':settle',
});
const messages = [];
const redis = { get:async()=>null, eval:async()=>1, xadd:async (stream,star,field,id) => messages.push(id) };
require.cache[gateway.resolve('./src/config/redis')] = { exports:{redis,healthCheck:async()=>true} };
const { pool } = gateway('./src/config/database');
const app = gateway('./src/app');
const { processBatch } = gateway('./src/services/outboxDispatcher');
const { reconcile } = gateway('./src/services/reconcile');
const ledger = require('../../ledger-service/src/settlement');
const request = gateway('supertest');
const post = (user, route, body, key) => request(app).post('/api/v1/'+route)
  .set('Authorization','Bearer '+gateway('jsonwebtoken').sign({id:user},process.env.JWT_SECRET))
  .set('Idempotency-Key',key).send(body);

// Keep credentials out of command arguments and the custom archive in memory.
// CI uses the service's client tools so their version matches the server.
function pgTool(tool, args, input) {
  const pg = {
    PGHOST:url.hostname, PGPORT:url.port || '5432', PGDATABASE:url.pathname.slice(1),
    PGUSER:decodeURIComponent(url.username), PGPASSWORD:decodeURIComponent(url.password),
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PG/i.test(name)));
  Object.assign(env,pg);
  const container = process.env.TEST_POSTGRES_CONTAINER;
  if (container && !/^[a-f0-9]{12,64}$/.test(container)) throw Error('Invalid PostgreSQL service ID');
  const command = container
    ? ['docker','exec','-i',...Object.keys(pg).flatMap(k=>['-e',k]),container,tool]
    : [tool];
  const result = spawnSync(command[0],[...command.slice(1),'--no-password',...args],
    {env,input,windowsHide:true,timeout:30000,maxBuffer:8*1024*1024});
  if (result.error) throw result.error;
  assert.equal(result.status,0,tool+' failed. '+result.stderr.toString());
  return result.stdout;
}

async function compareCopies() {
  for (const table of ['users','wallets','ledger_entries','settlements','payment_events','payment_activity',
    'idempotency_keys','outbox_events','account_postings','ledger_accounts','journal_entries','postings']) {
    const a = source+'.'+table, b = schema+'.'+table;
    const mismatch = await pool.query(`(TABLE ${a} EXCEPT ALL TABLE ${b})
      UNION ALL (TABLE ${b} EXCEPT ALL TABLE ${a}) LIMIT 1`);
    assert.equal(mismatch.rowCount,0,'Restore mismatch in '+table);
  }
}

test('a PostgreSQL archive preserves replay keys and resumes a confirmed refund after queue loss',
  {timeout:90000}, async () => {
    const owned = new Set();
    const payer=randomUUID(), merchant=randomUUID(), payKey=randomUUID(), refundKey=randomUUID();
    try {
      await pool.query('CREATE SCHEMA '+schema);
      owned.add(schema);
      for (const file of ['init.sql','migrations/003_operations.sql','migrations/004_recovery.sql', 'migrations/005_chargebacks.sql']) {
        await pool.query(readFileSync(path.join(__dirname,'../../scripts',file),'utf8'));
      }
      for (const id of [payer,merchant]) {
        await pool.query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'x')",[id,id+'@test.invalid']);
        await pool.query('INSERT INTO wallets(user_id) VALUES($1)',[id]);
      }
      await post(payer,'wallets/'+payer+'/topup',{amount:'100.00'},randomUUID()).expect(200);
      const pay = () => post(payer,'payments',{recipientId:merchant,amount:'12.34'},payKey).expect(201);
      const original = (await pay()).body;
      const id = original.payment.id;
      // Supply the fraud decision. The real dispatcher and ledger handle the money.
      await pool.query(`WITH approved AS (
        UPDATE ledger_entries SET status='approved',fraud_score=0 WHERE payment_id=$1 RETURNING payment_id)
        INSERT INTO outbox_events(event_type,payload)
        SELECT 'charge',jsonb_build_object('paymentId',payment_id) FROM approved`,[id]);
      await processBatch('charges');
      await processBatch('streams');
      assert.deepEqual(messages.splice(0),[id]);
      assert.equal(await ledger.settle({payment_id:id}),true);
      const refund = () => post(merchant,'payments/'+id+'/refunds',
        {amount:'2.34',reason:'Partial return'},refundKey).expect(202);
      const accepted = (await refund()).body;
      const ref = accepted.refund.id;
      await processBatch('charges');
      await processBatch('streams');
      assert.deepEqual(messages.splice(0),[ref]); // Lose the only published copy.
      assert.deepEqual(await reconcile(pool),[]);

      const archive = pgTool('pg_dump',['--format=custom','--schema='+schema]);
      await pool.query('ALTER SCHEMA '+schema+' RENAME TO '+source);
      owned.delete(schema);
      owned.add(source);
      pgTool('pg_restore',['--single-transaction','--no-owner','--no-privileges','--dbname='+url.pathname.slice(1)],archive);
      owned.add(schema);
      assert.equal((await pool.query('SELECT current_schema() AS name')).rows[0].name,schema);
      await compareCopies();
      assert.deepEqual(await reconcile(pool),[]);

      // A partial restore can balance today but lose both the provider outcome
      // in the timeline and the job to settle it. Leave the protected table intact.
      const check = await pool.connect();
      try {
        await check.query('BEGIN');
        await check.query("DELETE FROM outbox_events WHERE event_type='settlement' AND payload->>'paymentId'=$1",[ref]);
        await check.query(`CREATE TEMP TABLE payment_events ON COMMIT DROP AS
          SELECT * FROM ${schema}.payment_events WHERE payment_id<>$1 OR status<>'completed'`,[ref]);
        const issues = await reconcile(check);
        assert.deepEqual(issues.map(r=>[r.id,r.issue]),[
          [ref,'missing settlement job'],[ref,'payment history mismatch'],
        ]);
      } finally {
        await check.query('ROLLBACK');
        check.release();
      }
      assert.deepEqual((await pay()).body,original);
      assert.deepEqual((await refund()).body,accepted);
      assert.equal(await processBatch('charges'),0);

      // Advance only this restored job's five-minute delivery check.
      const job = await pool.query(`UPDATE outbox_events SET next_attempt_at=now()
        WHERE event_type='settlement' AND payload->>'paymentId'=$1 AND status='pending'`,[ref]);
      assert.equal(job.rowCount,1);
      await processBatch('streams');
      assert.deepEqual(messages,[ref]);
      const deliver = () => ledger.settle({payment_id:messages[0]});
      assert.deepEqual(await Promise.all([deliver(),deliver()]),[true,true]);
      const balances = await pool.query('SELECT user_id,balance FROM wallets');
      assert.deepEqual(Object.fromEntries(balances.rows.map(r=>[r.user_id,r.balance])),
        {[payer]:'90.00',[merchant]:'10.00'});
      assert.equal((await pool.query('SELECT count(*) FROM settlements')).rows[0].count,'2');
      assert.equal((await pool.query('SELECT count(*) FROM '+source+'.settlements')).rows[0].count,'1');
      const events = await pool.query('SELECT status FROM payment_events WHERE payment_id=$1 ORDER BY sequence',[ref]);
      assert.deepEqual(events.rows.map(r=>r.status),['approved','completed','settled']);
      await assert.rejects(pool.query('DELETE FROM payment_events WHERE payment_id=$1',[ref]),{code:'23514'});
      assert.deepEqual(await reconcile(pool),[]);
    } finally {
      await ledger.close();
      try {
        await pool.query('ROLLBACK');
        for (const name of owned) await pool.query('DROP SCHEMA '+name+' CASCADE');
      } finally { await pool.end(); }
    }
  });
