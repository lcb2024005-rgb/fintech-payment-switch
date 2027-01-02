// Each test owns a fresh schema. Only Redis transport and the external Stripe API are substituted.
const { test, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const gateway = createRequire(require.resolve('../../gateway/package.json'));
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL to a disposable database');
const schema = 'recovery_' + randomUUID().replaceAll('-', '');
Object.assign(process.env, {
  DATABASE_URL: process.env.TEST_DATABASE_URL, PGOPTIONS: '-c search_path=' + schema + ',public',
  NODE_ENV: 'test', PAYMENT_PROVIDER: 'stripe-test', JWT_SECRET: randomUUID(),
  STRIPE_SECRET_KEY: 'sk_test_offline', STRIPE_WEBHOOK_SECRET: 'whsec_offline',
});
const messages = [];
const redis = { eval: async () => 1, get: async () => null, xlen: async () => 0, xadd: async (...args) => messages.push(args) };
require.cache[gateway.resolve('./src/config/redis')] = { exports: { redis, healthCheck: async () => true } };
const { pool } = gateway('./src/config/database');
const stripe = gateway('./src/config/stripe');
const { processBatch } = gateway('./src/services/outboxDispatcher');
const ledger = require('../../ledger-service/src/settlement');
const app = gateway('./src/app');
const request = gateway('supertest');
const [alice, bob, reviewer, stranger] = Array.from({length:4}, () => randomUUID());
const token = id => 'Bearer ' + gateway('jsonwebtoken').sign({id}, process.env.JWT_SECRET);
const get = (user, url) => request(app).get('/api/v1' + url).set('Authorization', token(user));
const post = (user, url, data = {}, key = randomUUID()) => request(app).post('/api/v1' + url)
  .set('Authorization', token(user)).set('Idempotency-Key', key).send(data);
const one = async (sql, ...args) => (await pool.query(sql, args)).rows[0];
const state = async id => (await one('SELECT status FROM ledger_entries WHERE payment_id=$1', id)).status;
const source = file => readFileSync(path.resolve(__dirname, '../../scripts', file), 'utf8').replaceAll('\r\n','\n');
const available = async () => (await get(alice, '/wallets/' + alice)).body.wallet.availableBalance;
async function create() {
  const response = await post(alice, '/payments', {recipientId:bob, amount:'12.34'});
  assert.equal(response.status, 201, response.text);
  return response.body.payment.id;
}
async function approve(id) {
  const row = await one(`WITH approved AS (
    UPDATE ledger_entries SET status='approved',fraud_score=0.1 WHERE payment_id=$1 AND status='pending'
    RETURNING payment_id
  ) INSERT INTO outbox_events(event_type,payload)
    SELECT 'charge', jsonb_build_object('paymentId', payment_id) FROM approved RETURNING id`, id);
  return row?.id;
}
const expire = job => pool.query("UPDATE outbox_events SET created_at=now()-interval '26 hours', next_attempt_at=now() WHERE id=$1",[job]);
const receipt = id => ({id:'pi_recovered', metadata:{internal_payment_id:id}, currency:'usd',
  status:'succeeded', amount:1234, amount_received:1234, livemode:false});

beforeEach(async () => {
  messages.length = 0;
  await pool.query('CREATE SCHEMA ' + schema);
  for (const file of ['init.sql','migrations/003_operations.sql','migrations/004_recovery.sql','migrations/005_chargebacks.sql']) {
    await pool.query(source(file));
  }
  for (const id of [alice,bob,reviewer,stranger]) {
    await pool.query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'unused')",[id,id+'@test.invalid']);
    await pool.query("INSERT INTO wallets(user_id,balance) VALUES($1,$2)",[id,id===alice?100:0]);
  }
  await pool.query("INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status) VALUES(gen_random_uuid(),$1,100,'topup','completed')",[alice]);
  stripe.paymentIntents.create = async () => { throw Error('unexpected create'); };
  stripe.paymentIntents.retrieve = async () => { throw Error('unexpected lookup'); };
  stripe.refunds.create = async () => { throw Error('unexpected refund create'); };
  stripe.refunds.retrieve = async () => { throw Error('unexpected refund lookup'); };
});
afterEach(async () => { await pool.query('DROP SCHEMA ' + schema + ' CASCADE'); });
after(async () => { await ledger.close(); await pool.end(); });

function checkOutage(response) {
  assert.equal(response.status,503);
  assert.equal(response.headers['retry-after'],'1');
  assert.equal(response.headers['cache-control'],'no-store');
  assert.equal(response.body.code,'DATABASE_UNAVAILABLE');
  assert.match(response.body.message,/same Idempotency-Key/);
  assert.doesNotMatch(response.text,/ECONN|socket|private|postgres|stack/i);
}

test('disconnect during a locked payment aborts the claim and the same key recovers', {timeout:15000}, async()=>{
  const key = randomUUID();
  const send = ()=>post(alice,'/payments',{recipientId:bob,amount:'2.34'},key);
  const blocker = await pool.connect();
  const acquired = new Map();
  const remember = db=>acquired.set(db.processID,db);
  let pending;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM wallets WHERE user_id=$1 FOR UPDATE',[alice]);
    pool.on('acquire',remember);
    pending = send().then(r=>r);
    // Cut only the local socket that this request checked out and that our row lock blocks.
    let blocked;
    for (let i=0;i<200 && !blocked;i++) {
      const {rows} = await blocker.query(`SELECT pid FROM pg_locks
        WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
      blocked = rows.map(row=>acquired.get(row.pid)).find(Boolean);
      if (!blocked) await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.ok(blocked,'payment never reached the wallet lock');
    blocked.connection.stream.destroy();
    checkOutage(await pending);
  } finally {
    pool.off('acquire',remember);
    await blocker.query('ROLLBACK');
    blocker.release();
    await pending;
  }
  assert.equal((await one('SELECT count(*) FROM idempotency_keys')).count,'0');
  const retried = await send().expect(201);
  assert.deepEqual((await send().expect(201)).body,retried.body);
  assert.equal(await available(),97.66);
});

test('a lost PostgreSQL commit acknowledgement can be retried without a second reservation',async t=>{
  const key = randomUUID(), body = {recipientId:bob,amount:'2.34'};
  const connect = pool.connect.bind(pool);
  let dropped = false;
  // pool.query uses the callback form for authentication. Intercept the transaction only.
  t.mock.method(pool,'connect',(...args)=>{
    if (args.length || dropped) return connect(...args);
    return connect().then(db=>{
      const query = db.query.bind(db);
      t.mock.method(db,'query',async(sql,...params)=>{
        const result = await query(sql,...params);
        if (sql==='COMMIT' && !dropped) {
          dropped=true;
          throw Object.assign(Error('private socket details'),{code:'ECONNRESET'});
        }
        return result;
      });
      return db;
    });
  });
  checkOutage(await post(alice,'/payments',body,key));
  assert.ok(dropped);
  const stored = await one('SELECT response_body FROM idempotency_keys');
  const replies = await Promise.all(Array.from({length:6},()=>post(alice,'/payments',body,key).expect(201)));
  for (const reply of replies) assert.deepEqual(reply.body,stored.response_body);
  await post(alice,'/payments',{...body,amount:'3.00'},key).expect(409);
  assert.equal((await one("SELECT count(*) FROM ledger_entries WHERE type='payment'")).count,'1');
  assert.equal((await one("SELECT count(*) FROM outbox_events WHERE event_type='fraud_check'")).count,'1');
  assert.equal(await available(),97.66);
});

test('database outage during authentication is distinct from a broken SQL query', async t=>{
  const request = ()=>post(alice,'/payments',{recipientId:bob,amount:'1.00'});
  for (const code of ['57P01','57P03','ECONNREFUSED','42601']) {
    const mock = t.mock.method(pool,'query',async()=>{throw Object.assign(Error('private details'),{code});});
    const response = await request();
    mock.mock.restore();
    if (code==='42601') {
      assert.equal(response.status,500);
      assert.equal(response.headers['retry-after'],undefined);
      assert.equal(response.body.code,undefined);
    } else checkOutage(response);
  }
  assert.equal((await one('SELECT count(*) FROM idempotency_keys')).count,'0');
});

test('two gateway replicas collapse matching retries without exhausting their transaction pools',
  {timeout:30000}, async t => {
    const key = randomUUID();
    const replicas = Array.from({length:2}, () => new Worker(path.join(__dirname,'replay-worker.cjs'), {
      env: {...process.env, DB_POOL_SIZE:'2', PAYMENT_PROVIDER:'simulated'},
      workerData: { sender:alice, recipientId:bob, key, count:32 },
    }));
    t.after(() => Promise.all(replicas.map(worker => worker.terminate())));
    const results = await Promise.all(replicas.map(async worker => (await once(worker,'message'))[0]));
    assert.equal(results[0].id,results[1].id);
    assert.deepEqual(results.map(r => [r.checkouts,r.queued]),[[1,0],[1,0]]);
    const retry = await post(alice,'/payments',{recipientId:bob,amount:'2.34'},key).expect(201);
    assert.equal(retry.body.payment.id,results[0].id);
    await post(alice,'/payments',{recipientId:bob,amount:'2.35'},key).expect(409);
    assert.equal((await one("SELECT count(*) FROM ledger_entries WHERE type='payment'")).count,'1');
    assert.equal((await one("SELECT count(*) FROM outbox_events WHERE event_type='fraud_check'")).count,'1');
    assert.equal(await available(),97.66);
  });

test('in-flight retries remain isolated by actor, operation, payload and cancellation target', async () => {
  const { createPayment, cancelPayment } = gateway('./src/controllers/paymentController');
  const { topUp } = gateway('./src/controllers/walletController');
  const idempotencyKey = randomUUID();
  const call = (action, user, body, id) => action(
    { user:{id:user}, body, params:{id}, idempotencyKey },
    { status(code) { this.code = code; return this; }, json(body) { return {code:this.code, body}; } },
    err => { throw err; });
  const body = { recipientId:bob, amount:'2.34' };
  const scrape = async () => (await request(app).get('/metrics').expect(200)).text;
  const joined = text => Number(text.match(/^payment_idempotency_coalesced_total (\d+)$/m)?.[1]);
  const before = joined(await scrape());
  assert.ok(Number.isFinite(before));
  const [first,second,credit,other,matching] = await Promise.all([
    call(createPayment,alice,body),
    call(createPayment,alice,{...body,amount:'2.35'}),
    call(topUp,alice,body,alice),
    call(createPayment,stranger,body),
    call(createPayment,alice,{...body}),
  ]);
  assert.deepEqual(matching,first);
  const metrics = await scrape();
  assert.equal(joined(metrics),before+1);
  assert.match(metrics,/^payment_idempotency_inflight 0$/m);
  assert.ok(!metrics.includes(idempotencyKey));
  assert.deepEqual([first.code,second.code].sort(),[201,409]);
  assert.equal(credit.code,200);
  assert.equal(other.code,422);
  const original = (first.code===201?first:second).body.payment.id;
  const another = await create();
  const cancellations = await Promise.all([original,another].map(id=>call(cancelPayment,alice,{},id)));
  assert.deepEqual(cancellations.map(r=>r.code).sort(),[200,409]);
  assert.deepEqual((await Promise.all([state(original),state(another)])).sort(),['canceled','pending']);
});

test('a lost HTTP acceptance response can be retried without a second reservation', async () => {
  const key = randomUUID();
  const body = { recipientId:bob, amount:'3.21' };
  let status;
  const dropResponse = (req,res) => {
    res.end = () => { status = res.statusCode; res.destroy(); };
    app(req,res);
  };
  await assert.rejects(request(dropResponse).post('/api/v1/payments')
    .set('Authorization',token(alice)).set('Idempotency-Key',key).send(body), {code:'ECONNRESET'});
  assert.equal(status,201);
  const accepted = await one("SELECT payment_id FROM ledger_entries WHERE type='payment'");
  const retry = await post(alice,'/payments',body,key).expect(201);
  assert.equal(retry.body.payment.id,accepted.payment_id);
  assert.equal((await one("SELECT count(*) FROM outbox_events WHERE event_type='fraud_check'")).count,'1');
  assert.equal(await available(),96.79);
});

test('reconciliation identifies lost work immediately, including processing and refund jobs', async () => {
  const { reconcile } = gateway('./src/services/reconcile');
  const check = async (id, event) => {
    assert.deepEqual(await reconcile(pool),[]);
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      // A stale processed record cannot drive recovery. Leave the other jobs intact.
      const result = await db.query(`UPDATE outbox_events SET status='processed'
        WHERE payload->>'paymentId'=$1 AND event_type=$2 AND status='pending'`,[id,event]);
      assert.equal(result.rowCount,1);
      const issues = await reconcile(db);
      assert.deepEqual(issues.map(r=>[r.id,r.issue]),[[id,'missing '+event+' job']]);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  };
  const id = await create();
  await check(id,'fraud_check');
  const job = await approve(id);
  await check(id,'charge');
  stripe.paymentIntents.create = async () => ({...receipt(id),status:'processing',amount_received:0});
  await processBatch('charges');
  assert.equal(await state(id),'processing');
  await check(id,'charge');
  await pool.query("UPDATE outbox_events SET next_attempt_at=now() WHERE id=$1",[job]);
  stripe.paymentIntents.retrieve = async () => receipt(id);
  await processBatch('charges');
  await check(id,'settlement');
  await ledger.settle({payment_id:id});
  const result = await post(bob,'/payments/'+id+'/refunds',{amount:'2.34',reason:'Wrong size'}).expect(202);
  await check(result.body.refund.id,'refund');
});

test('payment history rejects an outcome that the ledger has not recorded', async () => {
  const id = await create();
  await assert.rejects(pool.query("INSERT INTO payment_events(payment_id,status) VALUES($1,'settled')",[id]),
    {code:'23514'});
  const response = await get(alice,'/payments/'+id+'/events');
  assert.deepEqual(response.body.events.map(e=>e.status),['pending']);
  await approve(id);
  assert.equal(await state(id),'approved');
});

test('payment history reconciliation catches damaged timelines despite balanced postings', async t => {
  const { reconcile } = gateway('./src/services/reconcile');
  const id = await settleOriginal(t);
  const refundId = (await refund(bob,id,'2.34')).body.refund.id;
  await ledger.settle({payment_id:refundId});
  assert.deepEqual(await reconcile(pool),[]);
  const db = await pool.connect();
  try {
    // Simulate an incomplete archive in a session-local copy. Keep the real history intact.
    await db.query('BEGIN');
    await db.query('CREATE TEMP TABLE payment_events ON COMMIT DROP AS TABLE '+schema+'.payment_events');
    await db.query('SAVEPOINT intact');
    const expectIssues = async ids => {
      const issues = await reconcile(db);
      assert.deepEqual(issues.map(row=>row.id).sort(),[...ids].sort());
      assert.ok(issues.every(row=>row.issue==='payment history mismatch' && Number(row.issue_count)===ids.length));
    };
    await db.query("DELETE FROM payment_events WHERE payment_id=$1 AND status='approved'",[id]);
    await expectIssues([id]);
    await db.query("DELETE FROM payment_events WHERE payment_id=$1 AND status='settled'",[refundId]);
    await expectIssues([id,refundId]);
    await db.query('DELETE FROM payment_events');
    await expectIssues([id,refundId]);
    await db.query('ROLLBACK TO intact');
    await db.query("DELETE FROM payment_events WHERE payment_id=$1 AND status='approved'",[refundId]);
    await expectIssues([refundId]);
    await db.query('ROLLBACK TO intact');
    await db.query("UPDATE payment_events SET snapshot=true WHERE payment_id=$1 AND status='completed'",[id]);
    await expectIssues([id]);
    await db.query("DELETE FROM payment_events WHERE payment_id=$1 AND status IN ('pending','approved')",[id]);
    await expectIssues([]); // A first migration snapshot can legitimately start at completed.
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
  assert.deepEqual(await reconcile(pool),[]);
});

test('payment history lost from an existing schema stays visible after rerunning migration 004', async () => {
  const id = await create();
  // Only the test's disposable schema. Emulate restoring an empty history table.
  await pool.query('TRUNCATE '+schema+'.payment_events');
  await pool.query(source('migrations/004_recovery.sql'));
  assert.equal((await one('SELECT count(*) FROM payment_events')).count,'0');
  const issues = await gateway('./src/services/reconcile').reconcile(pool);
  assert.deepEqual(issues.map(r=>[r.id,r.issue]),[[id,'payment history mismatch']]);
});

test('upgrading the event index covers reconciliation once and preserves the original timeline', async () => {
  const id = await create();
  await approve(id);
  const index = ()=>one(`SELECT indexrelid AS oid,indnkeyatts AS keys,indnatts AS columns,
    pg_get_indexdef(indexrelid,3,true) AS third,pg_get_indexdef(indexrelid,4,true) AS fourth
    FROM pg_index WHERE indexrelid='payment_events_order'::regclass`);
  const fresh = await index();
  // Reproduce the original migration in this test's private schema.
  await pool.query('DROP INDEX '+schema+'.payment_events_order');
  await pool.query('CREATE INDEX payment_events_order ON payment_events(payment_id,sequence)');
  const original = await index();
  assert.equal(original.columns,2);
  const migration = source('migrations/004_recovery.sql');
  await pool.query(migration);
  const upgraded = await index();
  assert.deepEqual({...upgraded,oid:null},{oid:null,keys:2,columns:4,third:'status',fourth:'snapshot'});
  assert.deepEqual({...fresh,oid:null},{...upgraded,oid:null});
  assert.notEqual(upgraded.oid,original.oid);
  await pool.query(migration);
  assert.deepEqual(await index(),upgraded);
  const response = await get(alice,'/payments/'+id+'/events');
  assert.deepEqual(response.body.events.map(e=>e.status),['pending','approved']);
});

test('a legacy snapshot and a previously quarantined bound intent survive upgrade', async () => {
  // Exercise the schema from before 003. A snapshot must not invent a past timeline.
  const old = 'before_' + schema;
  const db = await pool.connect();
  try {
    await db.query('CREATE SCHEMA ' + old);
    await db.query('SET search_path TO ' + old + ',public');
    const migration = source('migrations/004_recovery.sql');
    const bootstrap = source('init.sql');
    await db.query(bootstrap);
    await db.query(source('migrations/003_operations.sql'));
    const id = randomUUID();
    await db.query("INSERT INTO users(id,email,password_hash) VALUES ($1,'a','x'),($2,'b','x')",[alice,bob]);
    await db.query(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,type,amount,status,metadata,
      fraud_score,stripe_payment_intent_id) VALUES ($1,$2,$3,'payment',12.34,'processing',
      '{"provider":"stripe-test","flow":"v2"}',0,'pi_recovered')`,[id,alice,bob]);
    await db.query("INSERT INTO outbox_events(event_type,payload,status) VALUES('charge',$1,'failed')",
      [JSON.stringify({paymentId:id})]);
    await db.query(migration);
    await db.query(migration);
    assert.deepEqual((await db.query('SELECT status,snapshot FROM payment_events')).rows,
      [{status:'processing',snapshot:true}]);
    assert.equal((await db.query('SELECT status FROM outbox_events')).rows[0].status,'pending');
  } finally {
    await db.query('ROLLBACK');
    await db.query('SET search_path TO ' + schema + ',public');
    await db.query('DROP SCHEMA IF EXISTS ' + old + ' CASCADE');
    db.release();
  }
});

function webhook(intent, eventId = 'evt_' + randomUUID()) {
  const payload = JSON.stringify({id:eventId,type:'payment_intent.'+intent.status,
    livemode:false,data:{object:intent}});
  const header = stripe.webhooks.generateTestHeaderString({payload,secret:process.env.STRIPE_WEBHOOK_SECRET});
  return request(app).post('/api/v1/webhooks/stripe').type('json').set('stripe-signature',header).send(payload);
}

test('early signed success waits for a matching binding and survives duplicate delivery', async () => {
  const id = await create();
  await approve(id);
  const early = {...receipt(id), customer:'sensitive',client_secret:'never stored'};
  const duplicates = await Promise.all(Array.from({length:6},()=>webhook(early,'evt_same')));
  assert.ok(duplicates.every(r=>r.status===200));
  assert.equal(await state(id),'approved');
  stripe.paymentIntents.create = async () => ({...receipt(id),status:'processing',amount_received:0});
  await processBatch();
  assert.equal(await state(id),'completed');
  const rows = (await pool.query('SELECT * FROM provider_callbacks')).rows;
  assert.equal(rows.length,1);
  assert.equal(JSON.stringify(rows).includes('never stored'),false);
  assert.equal((await one("SELECT count(*) FROM outbox_events WHERE event_type='settlement'")).count,'1');
});

test('wrong early intents and conflicting provider amounts cannot release the reservation', async () => {
  const id = await create();
  await approve(id);
  await webhook({...receipt(id),id:'pi_other'});
  await webhook({...receipt(id),amount:100,amount_received:100});
  stripe.paymentIntents.create = async () => ({...receipt(id),status:'processing',amount_received:0});
  await processBatch();
  await webhook({...receipt(id),status:'canceled',amount_received:100});
  assert.equal(await state(id),'processing');
  assert.equal(await available(),87.66);
  await webhook(receipt(id));
  assert.equal(await state(id),'completed');
});

test('revocation while a provider lookup is in flight prevents reviewer action', async () => {
  const id = await create();
  const job = await approve(id);
  await expire(job);
  await processBatch();
  await pool.query('INSERT INTO payment_reviewers(user_id) VALUES ($1)',[reviewer]);
  stripe.paymentIntents.retrieve = async () => {
    await pool.query('DELETE FROM payment_reviewers WHERE user_id=$1',[reviewer]);
    return receipt(id);
  };
  const result = await post(reviewer,'/reviews/'+job+'/verify',{intentId:'pi_recovered'});
  assert.equal(result.status,404);
  assert.equal(await state(id),'approved');
  assert.equal(await available(),87.66);
});

test('a bound intent can still settle after 23 hours without creating another charge', async () => {
  const id = await create();
  const job = await approve(id);
  stripe.paymentIntents.create = async () => ({...receipt(id),status:'processing'});
  await processBatch();
  assert.equal(await state(id),'processing');
  await expire(job);
  stripe.paymentIntents.create = async () => { throw Error('must never recreate'); };
  stripe.paymentIntents.retrieve = async ref => ref === 'pi_recovered' ? receipt(id) : null;
  await processBatch();
  assert.equal(await state(id),'completed');
  assert.equal((await one('SELECT status FROM outbox_events WHERE id=$1',job)).status,'processed');
});

test('a sender can win cancellation exactly once before fraud approval', async () => {
  const id = await create();
  const url = '/payments/' + id + '/cancel';
  assert.equal(await available(),87.66);
  assert.equal((await post(bob,url)).status,404);
  const key = randomUUID();
  const results = await Promise.all([post(alice,url,{},key), post(alice,url,{},key)]);
  assert.deepEqual(results.map(r=>r.status),[200,200]);
  assert.deepEqual(results[0].body, results[1].body);
  assert.equal(await approve(id),undefined);
  assert.equal(await state(id),'canceled');
  assert.equal(await available(),100);
  assert.equal((await get(stranger,'/payments/'+id+'/events')).status,404);
  const history = await get(bob,'/payments/'+id+'/events');
  assert.deepEqual(history.body.events.map(e=>e.status),['pending','canceled']);
  assert.equal(history.text.includes('fraud_score'),false);
  const second = await create();
  assert.equal((await post(alice,'/payments/'+second+'/cancel',{},key)).status,409);
  assert.equal(await state(second),'pending');
});

test('fraud approval and cancellation serialize on the payment row', async () => {
  const id = await create();
  const [job, response] = await Promise.all([approve(id),post(alice,'/payments/'+id+'/cancel')]);
  assert.equal(response.status, job ? 409 : 200);
  assert.equal(await state(id),job ? 'approved' : 'canceled');
  assert.equal(await available(),job ? 87.66 : 100);
});

test('approval and settlement history survive retries and reject financial edits', async () => {
  const id = await create();
  await approve(id);
  stripe.paymentIntents.create = async () => receipt(id);
  await processBatch();
  await Promise.all(Array.from({length:8},()=>ledger.settle({payment_id:id})));
  const response = await get(alice,'/payments/'+id+'/events');
  assert.equal(response.status,200);
  assert.deepEqual(response.body.events.map(e=>e.status),['pending','approved','settling','settled']);
  await assert.rejects(pool.query("UPDATE ledger_entries SET status='pending' WHERE payment_id=$1",[id]),{code:'23514'});
  await assert.rejects(pool.query('UPDATE ledger_entries SET amount=123 WHERE payment_id=$1',[id]),{code:'23514'});
  await assert.rejects(pool.query('DELETE FROM payment_events WHERE payment_id=$1',[id]),{code:'23514'});
  await assert.rejects(pool.query('DELETE FROM settlements WHERE payment_id=$1',[id]),{code:'23514'});
  assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
});

test('stream publishers and provider workers claim disjoint jobs', async () => {
  const id = await create();
  await approve(id);
  const pending = await create();
  stripe.paymentIntents.create = async () => receipt(id);
  await processBatch('streams');
  assert.equal(await state(id),'approved');
  assert.deepEqual(messages.map(m=>m[3]),[pending]);
  await Promise.all([processBatch('charges'),processBatch('charges')]);
  assert.equal(await state(id),'completed');
  assert.equal(messages.length,1);
  await processBatch('streams');
  assert.deepEqual(messages.map(m=>m[3]),[pending,id]);
});

test('a slow provider does not stall publishing and shutdown drains the provider reply', { timeout:10000 }, async () => {
  const dispatcher = gateway('./src/services/outboxDispatcher');
  const { setTimeout: wait } = require('node:timers/promises');
  const id = await create();
  await approve(id);
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  stripe.paymentIntents.create = async () => { started.resolve(); return reply.promise; };
  dispatcher.start();
  try {
    await started.promise;
    const second = await create();
    for (let i=0;i<50 && !messages.some(m=>m[3]===second);i++) await wait(60);
    assert.ok(messages.some(m=>m[3]===second));
    assert.equal(dispatcher.healthy(),true);
    const drain = dispatcher.stop();
    reply.resolve(receipt(id));
    await drain;
    assert.equal(await state(id),'completed');
    assert.equal(dispatcher.healthy(),false);
  } finally {
    reply.resolve(receipt(id));
    await dispatcher.stop();
  }
});

test('review pages return a cursor only for remaining eligible jobs and tolerate malformed payloads', async () => {
  await pool.query('INSERT INTO payment_reviewers(user_id) VALUES ($1),($2)',[reviewer,alice]);
  const payments = Array.from({length:100},()=>randomUUID());
  await pool.query(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,status,metadata)
    SELECT payment_id,$1,$2,0.50,'payment','pending','{"flow":"v2","provider":"stripe-test"}'
    FROM unnest($3::uuid[]) payment_id`,[alice,bob,payments]);
  await pool.query("UPDATE ledger_entries SET status='approved',fraud_score=0.1 WHERE payment_id=ANY($1)",[payments]);
  const { rows } = await pool.query(`INSERT INTO outbox_events(event_type,payload,status)
    SELECT 'charge',jsonb_build_object('paymentId',payment_id),'failed'
    FROM unnest($1::uuid[]) payment_id RETURNING id`,[payments]);
  const jobs = rows.map(r=>r.id).sort();
  const invalid = [{}, {paymentId:null}, {paymentId:'not-a-uuid'}, {paymentId:{id:payments[0]}},
    {paymentId:payments[0].replaceAll('-','')}, {paymentId:'{'+payments[0]+'}'}];
  const bad = await pool.query(`INSERT INTO outbox_events(event_type,payload,status)
    SELECT 'charge',payload,'failed' FROM jsonb_array_elements($1::jsonb) payload RETURNING id`,
    [JSON.stringify(invalid)]);

  const first = await get(reviewer,'/reviews').expect(200);
  assert.deepEqual(first.body.reviews.map(r=>r.jobId),jobs.slice(0,50));
  assert.equal(first.body.next,jobs[49]);
  const last = await get(reviewer,'/reviews?after='+first.body.next).expect(200);
  assert.deepEqual(last.body.reviews.map(r=>r.jobId),jobs.slice(50));
  assert.equal(last.body.next,null);
  assert.deepEqual((await get(alice,'/reviews')).body,{reviews:[],next:null});
  await get(reviewer,'/reviews?after=invalid').expect(400);

  let lookups = 0;
  stripe.paymentIntents.retrieve = async () => { lookups++; return receipt(payments[0]); };
  for (const {id} of bad.rows) {
    await post(reviewer,'/reviews/'+id+'/verify',{intentId:'pi_recovered'}).expect(404);
  }
  assert.equal(lookups,0);
  assert.equal((await one("SELECT count(*) FROM outbox_events WHERE status='failed'")).count,
    String(jobs.length+invalid.length));
});

test('review verification locks only the chosen payment and protects the reviewer grant', async () => {
  await pool.query('INSERT INTO payment_reviewers(user_id) VALUES ($1)',[reviewer]);
  const chosen = await create(), other = await create();
  const job = await approve(chosen);
  await approve(other);
  await pool.query("UPDATE outbox_events SET status='failed' WHERE event_type='charge'");
  const { lock } = gateway('./src/services/reviewQueries');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(lock,[reviewer,job,'charge']);
    assert.deepEqual(result.rows.map(r=>r.payment_id),[chosen]);
    const probe = 'SELECT payment_id FROM ledger_entries WHERE payment_id=$1 FOR UPDATE NOWAIT';
    assert.equal((await pool.query(probe,[other])).rowCount,1);
    await assert.rejects(pool.query(probe,[chosen]),{code:'55P03'});
    await assert.rejects(pool.query('SELECT user_id FROM payment_reviewers WHERE user_id=$1 FOR UPDATE NOWAIT',
      [reviewer]),{code:'55P03'});
    await assert.rejects(pool.query('SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT',
      [reviewer]),{code:'55P03'});
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('an expired unknown charge requires a reviewer and exact provider evidence', async () => {
  const id = await create();
  const job = await approve(id);
  await expire(job);
  await processBatch();
  const url = '/reviews/' + job + '/verify';
  const body = {intentId:'pi_recovered'};
  assert.equal((await get(stranger,'/reviews')).status,403);
  assert.equal((await post(stranger,url,body)).status,403);
  await pool.query('INSERT INTO payment_reviewers(user_id) VALUES ($1),($2)',[reviewer,alice]);
  assert.equal((await post(alice,url,body)).status,404);
  const queue = await get(reviewer,'/reviews');
  assert.equal(queue.body.reviews[0].paymentId,id);
  assert.match((await request(app).get('/metrics')).text,/payment_review_queue_size 1\b/);
  for (const bad of [{amount:100,amount_received:100},{livemode:true},{metadata:{}},
    {id:'pi_other'},{status:'processing'},{currency:'gbp'},{amount_received:1}]) {
    stripe.paymentIntents.retrieve = async () => ({...receipt(id),...bad});
    assert.equal((await post(reviewer,url,body)).status,409);
  }
  assert.equal(await available(),87.66);
  assert.equal(await state(id),'approved');
  stripe.paymentIntents.retrieve = async () => receipt(id);
  const responses = await Promise.all(Array.from({length:6},()=>post(reviewer,url,body)));
  assert.equal(responses.filter(r=>r.status===200).length,1);
  assert.ok(responses.every(r=>[200,404,409].includes(r.status)));
  assert.equal(await state(id),'completed');
  assert.deepEqual((await get(reviewer,'/reviews')).body.reviews,[]);
  assert.equal((await one("SELECT count(*) FROM outbox_events WHERE event_type='settlement'")).count,'1');
  assert.equal((await one("SELECT count(*) FROM review_attempts WHERE outcome='completed' AND reviewer_id=$1",reviewer)).count,'1');
  assert.equal((await one("SELECT count(*) FROM review_attempts WHERE outcome='mismatch'")).count,'7');
  await ledger.settle({payment_id:id});
  assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
});

test('a failed lookup preserves the hold, and a verified cancellation releases it', async () => {
  const id = await create();
  const job = await approve(id);
  await expire(job);
  await processBatch();
  await pool.query('INSERT INTO payment_reviewers(user_id) VALUES ($1)',[reviewer]);
  const verify = () => post(reviewer,'/reviews/'+job+'/verify',{intentId:'pi_recovered'});
  assert.equal((await verify()).status,503);
  assert.equal(await available(),87.66);
  stripe.paymentIntents.retrieve = async () => ({...receipt(id),status:'canceled',amount_received:0});
  assert.equal((await verify()).status,200);
  assert.equal(await state(id),'failed');
  assert.equal(await available(),100);
  assert.equal((await one("SELECT count(*) FROM outbox_events WHERE event_type='settlement'")).count,'0');
  assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
});

test('upgrade resumes only known refund lookups, keeps unknown creates held and retires stale jobs', async () => {
  const original = await create();
  await approve(original);
  stripe.paymentIntents.create = async () => receipt(original);
  await processBatch('charges');
  await ledger.settle({payment_id:original});
  const requestRefund = async amount => {
    const response = await post(bob,'/payments/'+original+'/refunds',{amount,reason:'Returned item'});
    assert.equal(response.status,202,response.text);
    return response.body.refund.id;
  };
  const known = await requestRefund('2.34');
  const unknown = await requestRefund('1.00');
  await pool.query("UPDATE ledger_entries SET status='processing', provider_refund_id='re_bound' WHERE payment_id=$1",[known]);
  const quarantineRefunds = () => pool.query(`UPDATE outbox_events SET status='failed',created_at=now()-interval '2 days'
    WHERE event_type='refund'`);
  const jobStatus = async id => (await one(`SELECT status FROM outbox_events
    WHERE event_type='refund' AND payload->>'paymentId'=$1`,id)).status;
  const migration = source('migrations/004_recovery.sql');
  await quarantineRefunds();
  await pool.query(migration);
  assert.equal(await jobStatus(known),'pending');
  assert.equal(await jobStatus(unknown),'failed');
  const lookups = [];
  let creates = 0;
  stripe.refunds.create = async () => { creates++; throw Error('Unexpected create'); };
  stripe.refunds.retrieve = async id => {
    lookups.push(id);
    return {id,metadata:{refundId:known},status:'succeeded',payment_intent:'pi_recovered',currency:'usd',amount:234};
  };
  await processBatch('charges');
  assert.deepEqual(lookups,['re_bound']);
  assert.equal(creates,0);
  assert.equal(await state(known),'completed');
  await quarantineRefunds();
  await pool.query(migration);
  assert.equal(await jobStatus(known),'processed');
  assert.equal(await jobStatus(unknown),'failed');
  assert.equal(await state(unknown),'approved');
  assert.equal(await bobFunds(),9);
});

test('a quarantined refund can be recovered only with a receipt matching its original intent', async () => {
  const original = await create();
  await approve(original);
  stripe.paymentIntents.create = async () => receipt(original);
  await processBatch('charges');
  await ledger.settle({payment_id:original});
  const response = await post(bob,'/payments/'+original+'/refunds',{amount:'2.34',reason:'Duplicate item'});
  assert.equal(response.status,202,response.text);
  const id = response.body.refund.id;
  const job = (await one("SELECT id FROM outbox_events WHERE event_type='refund' AND payload->>'paymentId'=$1",id)).id;
  await expire(job);
  let creates = 0;
  stripe.refunds.create = async () => { creates++; throw Error('Must never recreate an ambiguous refund'); };
  await processBatch('charges');
  assert.equal(creates,0);
  await pool.query('INSERT INTO payment_reviewers(user_id) VALUES ($1),($2)',[reviewer,bob]);
  const queue = await get(reviewer,'/reviews');
  assert.equal(queue.body.reviews[0].operation,'refund');
  const verify = user => post(user,'/reviews/'+job+'/verify',{refundId:'re_recovered'});
  assert.equal((await verify(bob)).status,404);
  const result = {id:'re_recovered',metadata:{refundId:id},status:'succeeded',payment_intent:'pi_recovered',
    currency:'usd',amount:234,livemode:false};
  for (const bad of [{amount:235},{metadata:{refundId:original}},{payment_intent:'pi_different'},
    {livemode:true},{status:'pending'},{id:'re_wrong'}]) {
    stripe.refunds.retrieve = async () => ({...result,...bad});
    assert.equal((await verify(reviewer)).status,409);
  }
  assert.equal(await state(id),'approved');
  assert.equal(await bobFunds(),10);
  stripe.refunds.retrieve = async () => result;
  const race = await Promise.all([verify(reviewer),verify(reviewer)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,404]);
  assert.equal(await state(id),'completed');
  assert.equal((await one('SELECT status FROM outbox_events WHERE id=$1',job)).status,'processed');
  assert.equal((await one("SELECT count(*) FROM outbox_events WHERE event_type='settlement' AND payload->>'paymentId'=$1",id)).count,'1');
  await ledger.settle({payment_id:id});
  assert.equal(await available(),90);
  assert.deepEqual((await get(alice,'/payments/'+id+'/events')).body.events.map(e=>e.status),['approved','settling','settled']);
  assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
});

test('the database accepts fraud block reasons without permitting other metadata edits', async () => {
  const id = await create();
  await assert.rejects(pool.query(`UPDATE ledger_entries SET status='blocked',
      metadata=metadata || '{"provider":"simulated","blockReason":"fraud_score"}' WHERE payment_id=$1`,[id]),{code:'23514'});
  await pool.query(`UPDATE ledger_entries SET status='blocked',fraud_score=.3,
      metadata=metadata || '{"blockReason":"hourly_limit"}' WHERE payment_id=$1`,[id]);
  assert.equal((await get(alice,'/payments/'+id)).body.payment.blockReason,'hourly_limit');
  assert.equal(await available(),100);
});

test('fresh workers recover a charge and a refund after process death at provider commit',
  {timeout:60000}, async () => {
    // An independent client commits the offline provider receipt before the worker exits.
    await pool.query(`CREATE TABLE test_provider_receipts (
      provider_key text PRIMARY KEY, request jsonb NOT NULL, reference text UNIQUE NOT NULL,
      calls integer NOT NULL DEFAULT 1
    )`);
    async function runWorker(mode) {
      const worker = spawn(process.execPath, [path.join(__dirname,'provider-worker.cjs'),mode], {
        env: {...process.env, DISPATCH_LANE:'charges', WORKER_PROBE_PORT:'', DB_POOL_SIZE:'2'},
        stdio:'inherit', windowsHide:true, timeout:12000, killSignal:'SIGKILL',
      });
      const [code,signal] = await once(worker,'exit');
      assert.equal(signal,null,'Worker exceeded the test deadline');
      assert.equal(code,mode === 'crash' ? 73 : 0);
    }
    async function recover({id, type, amount, funds, held}) {
      const key = (type === 'charge' ? 'payment:' : 'refund:') + id;
      const job = await one(`SELECT id FROM outbox_events WHERE event_type=$1 AND payload->>'paymentId'=$2`,type,id);
      await runWorker('crash');
      const remote = await one('SELECT * FROM test_provider_receipts WHERE provider_key=$1',key);
      assert.ok(remote,'The provider must record the original idempotency key before the crash');
      assert.equal(remote.calls,1);
      assert.equal(remote.request.amount,amount);
      const local = () => one(`SELECT status,coalesce(provider_refund_id,stripe_payment_intent_id) AS reference
        FROM ledger_entries WHERE payment_id=$1`,id);
      assert.deepEqual(await local(),{status:'approved',reference:null});
      assert.equal(await funds(),held);
      assert.deepEqual(await one(`SELECT status,attempts,next_attempt_at>now() AS leased
        FROM outbox_events WHERE id=$1`,job.id),{status:'pending',attempts:1,leased:true});
      assert.equal(await processBatch('charges'),0,'A live lease must exclude another worker');

      // Only advance the claimed job's lease. Keep its original creation time and provider key.
      await pool.query('UPDATE outbox_events SET next_attempt_at=now() WHERE id=$1',[job.id]);
      await runWorker('recover');
      assert.deepEqual(await local(),{status:'completed',reference:remote.reference});
      assert.deepEqual(await one('SELECT status,attempts FROM outbox_events WHERE id=$1',job.id),
        {status:'processed',attempts:2});
      assert.deepEqual(await one('SELECT * FROM test_provider_receipts WHERE provider_key=$1',key),
        {...remote,calls:2});
      assert.equal(await funds(),held);
      await processBatch('streams');
      assert.equal(messages.filter(m=>m[3]===id).length,1);
      const outcomes = await Promise.all([ledger.settle({payment_id:id}),ledger.settle({payment_id:id})]);
      assert.deepEqual(outcomes,[true,true]);
      assert.equal(await state(id),'settled');
      assert.equal((await one('SELECT count(*) FROM settlements WHERE payment_id=$1',id)).count,'1');
      return remote;
    }
    const original = await create();
    await approve(original);
    const charge = await recover({id:original,type:'charge',amount:1234,funds:available,held:87.66});
    assert.equal(await bobFunds(),12.34);
    const response = await post(bob,'/payments/'+original+'/refunds',{amount:'2.34',reason:'Partial return'});
    assert.equal(response.status,202,response.text);
    const refund = await recover({id:response.body.refund.id,type:'refund',amount:234,funds:bobFunds,held:10});
    assert.equal(refund.request.payment_intent,charge.reference);
    assert.equal((await one('SELECT count(*) FROM test_provider_receipts')).count,'2');
    assert.equal(await available(),90);
    assert.equal(await bobFunds(),10);
    assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
  });

test('a late response after lease takeover closes quarantine exactly once', async () => {
  const id = await create();
  const job = await approve(id);
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  stripe.paymentIntents.create = async () => { started.resolve(); return delayed.promise; };
  const oldWorker = processBatch('charges');
  await started.promise;
  await expire(job);
  await processBatch('charges');
  assert.equal((await one('SELECT status FROM outbox_events WHERE id=$1',job)).status,'failed');
  delayed.resolve(receipt(id));
  await oldWorker;
  assert.equal((await one('SELECT status FROM outbox_events WHERE id=$1',job)).status,'processed');
  assert.equal((await one("SELECT count(*) FROM outbox_events WHERE event_type='settlement'")).count,'1');
});

async function settleOriginal(t) {
  const config = gateway('./src/config');
  config.provider = 'simulated';
  t.after(() => { config.provider = 'stripe-test'; });
  const id = await create();
  await approve(id);
  await processBatch();
  await ledger.settle({payment_id:id});
  assert.equal(await state(id),'settled');
  return id;
}
const refund = (user, id, amount, key) => post(user,'/payments/'+id+'/refunds',{amount},key);
const bobFunds = async () => (await get(bob,'/wallets/'+bob)).body.wallet.availableBalance;

test('partial refunds reserve the original recipient’s money and post only once', async t => {
  const original = await settleOriginal(t);
  assert.equal((await refund(alice,original,1)).status,404);
  assert.equal((await refund(stranger,original,1)).status,404);
  assert.equal((await refund(bob,original,'0.001')).status,400);
  const key = randomUUID();
  const responses = await Promise.all(Array.from({length:6},()=>refund(bob,original,'2.34',key)));
  assert.deepEqual(responses.map(r=>r.status),Array(6).fill(201));
  const id = responses[0].body.refund.id;
  assert.ok(responses.every(r=>r.body.refund.id===id));
  assert.equal((await refund(bob,original,2,key)).status,409);
  assert.equal(await bobFunds(),10);
  assert.equal(await available(),87.66);
  assert.equal((await post(bob,'/payments',{recipientId:alice,amount:11})).status,422);
  await processBatch('streams');
  assert.ok(messages.some(m=>m[0]==='ledger:settlements' && m[3]===id));
  await Promise.all(Array.from({length:10},()=>ledger.settle({payment_id:id,amount:'9999',recipient_id:stranger})));
  assert.equal(await state(original),'settled');
  assert.equal(await state(id),'settled');
  assert.equal(await available(),90);
  assert.equal(await bobFunds(),10);
  assert.equal((await get(alice,'/payments/'+id)).body.payment.originalPaymentId,original);
  assert.equal((await one('SELECT count(*) FROM settlements')).count,'2');
  const legs = await pool.query(`SELECT payment_id,user_id,amount FROM journal_postings
    WHERE payment_id IN ($1,$2) ORDER BY amount`, [original,id]);
  assert.deepEqual(legs.rows, [
    {payment_id:original,user_id:alice,amount:'-12.34'}, {payment_id:id,user_id:bob,amount:'-2.34'},
    {payment_id:id,user_id:alice,amount:'2.34'}, {payment_id:original,user_id:bob,amount:'12.34'},
  ]);
  assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
});

test('independent refunds cannot overrun a payment even when the wallet has spare funds', async t => {
  const original = await settleOriginal(t);
  await post(bob,'/wallets/'+bob+'/topup',{amount:100});
  const results = await Promise.all([refund(bob,original,8),refund(bob,original,8)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,422]);
  const remainder = await refund(bob,original,'4.34');
  assert.equal(remainder.status,201);
  assert.equal((await refund(bob,original,'0.01')).status,422);
  for (const r of [...results,remainder].filter(r=>r.status===201)) {
    assert.equal(await ledger.settle({payment_id:r.body.refund.id}),true);
  }
  assert.equal(await bobFunds(),100);
  assert.equal(await available(),100);
  const returned = await pool.query(`SELECT user_id,sum(p.amount) AS net FROM journal_postings p
    JOIN ledger_entries l USING(payment_id) WHERE l.original_payment_id=$1 GROUP BY user_id ORDER BY net`, [original]);
  assert.deepEqual(returned.rows, [{user_id:bob,net:'-12.34'}, {user_id:alice,net:'12.34'}]);
  assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
});

test('simulated refunds cannot reverse a Stripe payment or spend a reservation', async t => {
  const stripeId = await create();
  await approve(stripeId);
  stripe.paymentIntents.create = async () => receipt(stripeId);
  await processBatch();
  await ledger.settle({payment_id:stripeId});
  assert.equal((await refund(bob,stripeId,1)).status,409);
  const simId = await settleOriginal(t);
  assert.equal((await refund(bob,stripeId,1)).status,409);
  assert.equal((await post(bob,'/payments',{recipientId:alice,amount:24})).status,201);
  assert.equal((await refund(bob,simId,1)).status,422);
});

test('wallet statement shows only committed postings, newest first with a stable cursor', async t => {
  const original = await settleOriginal(t);
  const url = '/wallets/'+alice+'/statement';
  const first = await get(alice,url+'?limit=1');
  assert.equal(first.status,200);
  assert.equal(first.body.entries[0].paymentId,original);
  assert.equal(first.body.entries[0].amount,'-12.34');
  assert.equal((await get(stranger,url)).status,404);
  assert.equal((await get(alice,url+'?before=bad')).status,400);
  const r = await refund(bob,original,2);
  assert.equal((await get(alice,url)).body.entries.length,2);
  await ledger.settle({payment_id:r.body.refund.id});
  const older = await get(alice,url+'?before='+first.body.next);
  assert.deepEqual(older.body.entries.map(e=>e.amount),['100.00']);
  const statement = await get(alice,url);
  assert.deepEqual(statement.body.entries.map(e=>e.amount),['2.00','-12.34','100.00']);
  assert.deepEqual((await pool.query(
    'SELECT payment_id FROM account_postings GROUP BY payment_id HAVING count(*)<>2 OR sum(amount)<>0'
  )).rows,[]);
});

test('statement cursors keep ties, microseconds and undated legacy credits across page boundaries', async () => {
  const url = '/wallets/'+alice+'/statement';
  const opening = (await get(alice,url)).body.entries[0].paymentId;
  const ids = Array.from({length:6},() => randomUUID()).sort();
  const times = ['2024-01-01 00:00:00.000124+00','2024-01-01 00:00:00.000123+00',
    '2024-01-01 00:00:00.000123+00',null,null,null];
  for (const [i,id] of ids.entries()) {
    await pool.query(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status,created_at)
      VALUES($1,$2,1,'topup','completed',$3)`,[id,i===5?bob:alice,times[i]]);
  }
  const entries = [];
  let cursor;
  for (let page=0;page<3;page++) {
    const response = await get(alice,url+'?limit=2'+(cursor?'&before='+cursor:'')).expect(200);
    entries.push(...response.body.entries);
    cursor = response.body.next;
    if (page<2) assert.equal(cursor,entries.at(-1).paymentId);
  }
  assert.equal(cursor,null);
  assert.deepEqual(entries.map(e=>e.paymentId),[opening,ids[0],ids[2],ids[1],ids[4],ids[3]]);
  assert.deepEqual(entries.slice(-2).map(e=>e.postedAt),[null,null]);
  const tail = await get(alice,url+'?before='+ids[4]).expect(200);
  assert.deepEqual(tail.body.entries.map(e=>e.paymentId),[ids[3]]);
  assert.deepEqual((await get(alice,url+'?before='+ids[5])).body,{entries:[],next:null});
});

test('lost provider replies and erased stream deliveries conserve cents across replicas', {timeout:30000}, async () => {
  // 24 amounts from $0.50 to $0.73. Every third item declines, beginning at
  // $0.50. The independently calculated successful total is $9.92.
  const ids = await Promise.all(Array.from({length:24},async (_,i) => {
    const key = randomUUID();
    const submit = () => post(alice,'/payments',{recipientId:bob,amount:'0.'+(50+i)},key);
    const [a,b] = await Promise.all([submit(),submit()]);
    assert.equal(a.status,201,a.text);
    assert.equal(a.body.payment.id,b.body.payment.id);
    return a.body.payment.id;
  }));
  await Promise.all(ids.map(approve));
  const provider = new Map();
  stripe.paymentIntents.create = async (params,{idempotencyKey}) => {
    if (!provider.has(idempotencyKey)) {
      const declined = (params.amount-50)%3 === 0;
      provider.set(idempotencyKey,{...params,id:'pi_'+randomUUID(),livemode:false,
        status:declined?'requires_payment_method':'succeeded', amount_received:declined?0:params.amount});
      throw Error('Connection dropped after provider committed');
    }
    return provider.get(idempotencyKey);
  };
  async function drain(lane) {
    for (let i=0;i<10;i++) {
      const batch = await Promise.all(Array.from({length:4},()=>processBatch(lane)));
      if (!batch.some(Boolean)) return;
    }
    assert.fail('Queue did not drain');
  }
  await drain('charges');
  assert.equal(await available(),85.24);
  await pool.query("UPDATE outbox_events SET next_attempt_at=now() WHERE event_type='charge'");
  await drain('charges');
  assert.equal(provider.size,24);
  await drain('streams');
  assert.equal(messages.length,16);
  messages.length = 0; // simulate Redis losing all publications before consumption
  await pool.query("UPDATE outbox_events SET next_attempt_at=now() WHERE event_type='settlement'");
  await drain('streams');
  assert.equal(new Set(messages.map(m=>m[3])).size,16);
  const posted = await Promise.all([...messages,...messages].map(m=>ledger.settle({payment_id:m[3]})));
  assert.ok(posted.every(Boolean));
  assert.equal((await one('SELECT count(*) FROM settlements')).count,'16');
  assert.equal(await available(),90.08);
  assert.equal(await bobFunds(),9.92);
  assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
});
