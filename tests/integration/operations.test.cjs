// Disposable schema. Provider and Redis are substituted here; pipeline.test runs real streams.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const gateway = require('node:module').createRequire(path.join(root, 'gateway/package.json'));
const schema = 'cases_' + randomUUID().replaceAll('-', '');
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL');
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER:'stripe-test',
  STRIPE_SECRET_KEY: 'sk_test_offline', JWT_SECRET: randomUUID(),
  DATABASE_URL: process.env.TEST_DATABASE_URL, PGOPTIONS: '-c search_path=' + schema + ',public' });
const { pool } = gateway('./src/config/database');
const ledger = require('../../ledger-service/src/settlement');
const { reconcile } = gateway('./src/services/reconcile');
const request = gateway('supertest');
const stripe = gateway('./src/config/stripe');
const jwt = gateway('jsonwebtoken');
const redis = { get: async () => null, xlen: async () => 0, xadd: async () => 'ok', eval: async () => [0,0] };
require.cache[gateway.resolve('./src/config/redis')] = { exports: { redis, healthCheck: async () => true } };
const app = gateway('./src/app');
const { processBatch } = gateway('./src/services/outboxDispatcher');
const { processRefund } = gateway('./src/services/refund');
const operator = randomUUID();
const auth = id => 'Bearer ' + jwt.sign({ id, is_operator: true }, process.env.JWT_SECRET);
const get = (user, route) => request(app).get('/api/v1/' + route).set('Authorization',auth(user));
const write = (user, route, data, key=randomUUID()) => request(app).post('/api/v1/' + route)
  .set('Authorization',auth(user)).set('Idempotency-Key',key).send({reason:'Customer request',...data});
const refund = (user,id,amount,key) => write(user,'payments/'+id+'/refunds',{amount},key);
const dispute = (user,id,key) => write(user,'payments/'+id+'/disputes',{},key);
const decide = (user,id,decision,key) => write(user,'admin/payments/'+id+'/decision',{decision},key);
const getWallet = async user => (await get(user, 'wallets/'+user).expect(200)).body.wallet;
const run = (sql,...args) => pool.query(sql,args);
const one = async (...args) => (await run(...args)).rows[0];

async function user(balance=0, admin=false, id=randomUUID()) {
  await run("INSERT INTO users(id,email,password_hash,is_operator) VALUES($1,$2,'na',$3)",id,id+'@test.test',admin);
  await run('INSERT INTO wallets(user_id,balance) VALUES ($1,$2)',id,balance);
  if (balance) await run(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
    VALUES(gen_random_uuid(),$1,$2,'topup','completed')`,id,balance);
  return id;
}

async function fixture(admin=false) {
  const from = await user(100,admin), to = await user(), id = randomUUID();
  await run(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,metadata)
    VALUES ($1,$2,$3,50,'payment','{"flow":"v2","provider":"stripe-test"}')`,id,from,to);
  await run("UPDATE ledger_entries SET status='approved',fraud_score=0.12 WHERE payment_id=$1",id);
  await run("UPDATE ledger_entries SET status='completed',stripe_payment_intent_id=$2 WHERE payment_id=$1",id,'pi_'+id);
  assert.ok(await ledger.settle({payment_id:id}));
  return {from,to,id};
}
const provider = params => ({...params,object:'refund',id:'re_'+params.metadata.refundId,currency:'usd',status:'succeeded'});
before(async () => {
  await run('CREATE SCHEMA '+schema);
  for (const file of ['init.sql','migrations/003_operations.sql', 'migrations/004_recovery.sql', 'migrations/005_chargebacks.sql']) {
    await run(readFileSync(path.join(root,'scripts',file),'utf8'));
  }
  await user(0,true,operator);
  stripe.refunds.create = async (params, opts) => {
    assert.equal(opts.idempotencyKey, 'refund:'+params.metadata.refundId);
    return provider(params);
  };
});
after(async () => {
  await ledger.close();
  await run('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
  await pool.end();
});

test('the operator sees published work waiting for a healthy consumer independently of dispatch', async t => {
  const summary = async () => (await get(operator,'admin/summary').expect(200)).body.health;
  t.mock.method(redis,'get',async key => key.endsWith(':heartbeat') ? '1' : null);
  let ledgerAge = 31;
  t.mock.method(redis,'eval',async (_script,keys,stream)=>{
    assert.equal(keys,1);
    return stream === (process.env.LEDGER_STREAM_NAME || 'ledger:settlements') ? [2,ledgerAge] : [5,30];
  });
  const waiting = await summary();
  assert.equal(waiting.lag,0);
  assert.deepEqual(waiting.workers,{fraud:true,ledger:true});
  assert.deepEqual(waiting.streamBacklog,{
    fraud:{entries:5,oldestSeconds:30},ledger:{entries:2,oldestSeconds:31},
  });
  assert.equal(waiting.alerts.length,1);
  assert.match(waiting.alerts[0],/ledger.*31 seconds/);
  ledgerAge = 30;
  assert.deepEqual((await summary()).alerts,[]);
});

test('dispatch lag identifies overdue provider jobs and stream publications independently', async t => {
  const id = randomUUID();
  const summary = async () => (await get(operator,'admin/summary').expect(200)).body.health;
  const metrics = async () => (await request(app).get('/metrics').expect(200)).text;
  t.mock.method(redis,'get',async key => key.endsWith(':heartbeat') ? '1' : null);
  t.after(() => run("DELETE FROM outbox_events WHERE payload->>'paymentId'=$1",id));
  const seed = (type,status,delay) => run(`INSERT INTO outbox_events(event_type,status,payload,next_attempt_at)
    VALUES($1,$2,$3,now()-$4::int*interval '1 second')`,type,status,JSON.stringify({paymentId:id}),delay);
  await seed('charge','processed',900);
  await seed('refund','failed',900);
  await seed('settlement','pending',-3600);
  const quiet = await summary();
  assert.deepEqual(quiet.dispatchLagSeconds,{charges:0,streams:0});
  assert.equal(quiet.lag,0);
  await seed('charge','pending',95);
  await seed('refund','pending',160);
  await seed('fraud_check','pending',75);
  await seed('settlement','pending',110);
  const late = await summary();
  assert.ok(late.dispatchLagSeconds.charges >= 160);
  assert.ok(late.dispatchLagSeconds.streams >= 110);
  assert.equal(late.lag,late.dispatchLagSeconds.charges);
  assert.ok(late.alerts.some(a => a.includes('Charges and refunds')));
  assert.ok(late.alerts.some(a => a.includes('Stream publication')));
  const scrape = await metrics();
  assert.match(scrape,/payment_outbox_lane_oldest_due_seconds\{lane="charges"\} [1-9]\d*/);
  assert.match(scrape,/payment_outbox_lane_oldest_due_seconds\{lane="streams"\} [1-9]\d*/);
  assert.ok(!scrape.includes(id));
  await run(`UPDATE outbox_events SET next_attempt_at=now()+interval '1 hour'
    WHERE payload->>'paymentId'=$1 AND event_type IN ('charge','refund')`,id);
  const partial = await summary();
  assert.equal(partial.dispatchLagSeconds.charges,0);
  assert.ok(partial.dispatchLagSeconds.streams >= 110);
  assert.equal(partial.lag,partial.dispatchLagSeconds.streams);
  assert.ok(!partial.alerts.some(a => a.includes('Charges and refunds')));
  await run("UPDATE outbox_events SET status='processed' WHERE payload->>'paymentId'=$1 AND status='pending'",id);
  const cleared = await metrics();
  assert.match(cleared,/payment_outbox_lane_oldest_due_seconds\{lane="charges"\} 0\n/);
  assert.match(cleared,/payment_outbox_lane_oldest_due_seconds\{lane="streams"\} 0\n/);
  assert.match(cleared,/payment_outbox_oldest_due_seconds 0\n/);
});

test('database role is required even with a forged role claim; a revoked role takes effect immediately', async () => {
  const id = await user();
  await request(app).get('/api/v1/admin/summary').expect(401);
  for (const route of ['summary','cases','reconciliation']) await get(id,'admin/'+route).expect(403);
  await run('UPDATE users SET is_operator=true WHERE id=$1',id);
  await get(id,'admin/summary').expect(200);
  await run('UPDATE users SET is_operator=false WHERE id=$1',id);
  await get(id,'admin/summary').expect(403);
});

test('only recipient can refund, sender can dispute, and evidence/amounts are validated', async () => {
  const {from,to,id}=await fixture();
  await refund(from,id,'1.00').expect(404);
  await refund(operator,id,'1.00').expect(404);
  await dispute(to,id).expect(404);
  await dispute(operator,id).expect(404);
  for (const amount of ['0','1.005','bad',-1]) await refund(to,id,amount).expect(400);
  await refund(to,id,'50.01').expect(409);
  await write(to,'payments/'+id+'/refunds',{amount:'1.00',recipientId:operator}).expect(400);
  await request(app).post('/api/v1/payments/'+id+'/refunds').set('Authorization',auth(to))
    .send({reason:'No key',amount:1}).expect(400);
  const topup = await one("SELECT payment_id FROM ledger_entries WHERE type='topup' AND recipient_id=$1",from);
  // Top-ups are outside the collection of refundable transfers.
  await refund(from,topup.payment_id,'1.00').expect(404);
});

test('racing partial refunds, replay and duplicate delivery preserve the cap and both wallet histories', async () => {
  const {from,to,id}=await fixture();
  const key=randomUUID();
  const replies=await Promise.all(Array.from({length:5},()=>refund(to,id,'9.95',key).expect(202)));
  assert.equal(new Set(replies.map(r=>r.body.refund.id)).size,1);
  await refund(to,id,'8.95',key).expect(409);
  await refund(to,randomUUID(),'9.95',key).expect(409);
  const race=await Promise.all([refund(to,id,'35.00'),refund(to,id,'35.00')]);
  assert.deepEqual(race.map(r=>r.status).sort(),[202,409]);
  await dispute(from,id).expect(409);
  assert.equal((await getWallet(to)).availableBalance,5.05);
  const ids=[replies[0].body.refund.id,race.find(r=>r.status===202).body.refund.id];
  await processBatch();
  await processBatch();
  for (const payment_id of ids) {
    await Promise.all(Array.from({length:6},()=>ledger.settle({payment_id,amount:500,recipient_id:operator})));
  }
  assert.equal((await getWallet(to)).balance,5.05);
  assert.equal((await getWallet(from)).balance,94.95);
  assert.equal((await get(from,'payments/'+id)).body.payment.refundable,'5.05');
  assert.equal((await get(to,'payments?direction=refund&status=posted')).body.payments.length,2);
  assert.equal((await get(to,'wallets/me/cash-flow')).body.days[0].outgoing,'44.95');
  await refund(from,ids[0],'1.00').expect(409);
  assert.deepEqual(await reconcile(pool),[]);
});

test('reviewers cannot decide their own dispute; concurrent approval creates one compensating entry',async () => {
  const {from,to,id}=await fixture(true);
  const key=randomUUID();
  await dispute(from,id,key).expect(201);
  await dispute(from,id,key).expect(201);
  await dispute(from,id).expect(409);
  await refund(to,id,1).expect(409);
  await decide(to,id,'approved').expect(403);
  await decide(from,id,'approved').expect(403);
  assert.equal((await get(operator,'admin/cases?queue=disputes')).body.cases[0].id,id);
  const race=await Promise.all([decide(operator,id,'approved'),decide(operator,id,'approved')]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const payment_id=race.find(r=>r.status===200).body.refund.id;
  await processRefund(payment_id);
  assert.ok(await ledger.settle({payment_id}));
  await refund(to,id,1).expect(409);
  assert.equal((await getWallet(from)).balance,100);
  assert.equal((await getWallet(to)).balance,0);
  const legs = await run('SELECT user_id,amount FROM journal_postings WHERE payment_id=$1 ORDER BY amount',payment_id);
  assert.deepEqual(legs.rows,[{user_id:to,amount:'-50.00'},{user_id:from,amount:'50.00'}]);
  assert.equal((await get(operator,'admin/cases?queue=activity')).body.cases[0].action,'approved');
  assert.deepEqual(await reconcile(pool),[]);
});

test('reserved funds cannot be spent by an approved dispute; rejection leaves both balances intact',async () => {
  const {from,to,id}=await fixture();
  await request(app).post('/api/v1/payments').set('Authorization',auth(to))
    .set('Idempotency-Key',randomUUID()).send({amount:'0.50',recipientId:from}).expect(201);
  await dispute(from,id).expect(201);
  await decide(operator,id,'approved').expect(422);
  await decide(operator,id,'rejected').expect(200);
  await decide(operator,id,'approved').expect(409);
  assert.equal((await getWallet(to)).availableBalance,49.50);
  assert.equal((await getWallet(from)).balance,50);
  assert.equal((await get(from,'payments/'+id)).body.payment.dispute,'rejected');
});

test('provider ambiguity preserves the hold, pending intent is retrieved, failure reopens the case',async t=>{
  const {from,to,id}=await fixture();
  await dispute(from,id).expect(201);
  const refundId=(await decide(operator,id,'approved')).body.refund.id;
  const create=t.mock.method(stripe.refunds,'create',async params=>({...provider(params),amount:1}));
  await assert.rejects(processRefund(refundId),/mismatch/);
  create.mock.mockImplementation(async params=>({...provider(params),livemode:true}));
  await assert.rejects(processRefund(refundId),/mismatch/);
  assert.equal((await getWallet(to)).availableBalance,0);
  let pending;
  create.mock.mockImplementation(async params=>(pending={...provider(params),status:'pending'}));
  await assert.rejects(processRefund(refundId),/Awaiting/);
  t.mock.method(stripe.refunds,'retrieve',async () => ({...pending,status:'failed'}));
  await processRefund(refundId);
  assert.equal(create.mock.callCount(),3);
  assert.equal((await getWallet(to)).availableBalance,50);
  assert.equal((await get(from,'payments/'+id)).body.payment.dispute,'open');
  assert.equal((await get(operator,'admin/cases?queue=failed')).body.cases[0].id,refundId);
  await write(operator,'admin/payments/'+refundId+'/review',{}).expect(200);
  assert.equal((await get(operator,'admin/cases?queue=failed')).body.cases.length,0);
  assert.deepEqual(await reconcile(pool),[]);
});

test('health alerts, review queues and read-only reconciliation report actual anomalies',async t=>{
  const {from,to}=await fixture();
  const id=randomUUID();
  await run(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,status,metadata,created_at)
    VALUES ($1,$2,$3,1,'payment','pending','{"flow":"v2"}',now()-interval '16 minutes')`,id,from,to);
  const summary=await get(operator,'admin/summary').expect(200);
  assert.equal(summary.body.health.stalled,1);
  assert.equal(summary.body.health.workers.ledger,false);
  assert.equal((await get(operator,'admin/cases?queue=stalled')).body.cases[0].id,id);
  const metrics=await request(app).get('/metrics').expect(200);
  assert.match(metrics.text,/payment_stalled_total_current 1/);
  assert.match(metrics.text,/payment_worker_up\{worker="ledger"\} 0/);
  const issues=await get(operator,'admin/reconciliation').expect(200);
  assert.deepEqual(issues.body.issues.map(r=>r.issue),['missing fraud_check job','stalled payment']);
  await run("UPDATE ledger_entries SET status='blocked',fraud_score=.90 WHERE payment_id=$1",id);
  assert.equal((await get(operator,'admin/cases?queue=blocked')).body.cases[0].id,id);
  await write(operator,'admin/payments/'+id+'/review',{}).expect(200);
  await write(operator,'admin/payments/'+id+'/review',{}).expect(409);
  assert.equal((await get(operator,'admin/summary')).body.counts.blocked,0);
  t.mock.method(redis,'get',async key=>key.endsWith(':heartbeat')?'1':null);
  assert.deepEqual((await get(operator,'admin/summary')).body.health.alerts,[]);
  await run('UPDATE wallets SET balance=balance+0.01 WHERE user_id=$1',to);
  const check=await get(operator,'admin/reconciliation').expect(200);
  assert.equal(check.body.issues[0].issue,'wallet balance mismatch');
  assert.equal((await getWallet(to)).balance,50.01);
});
