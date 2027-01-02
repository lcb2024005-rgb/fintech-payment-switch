// Run only with a disposable PostgreSQL database. No Stripe/Redis credentials required.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const gateway = createRequire(path.resolve(__dirname, '../../gateway/package.json'));
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL to a disposable PostgreSQL instance');
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.NODE_ENV = 'test';
process.env.PAYMENT_PROVIDER = 'stripe-test';
process.env.JWT_SECRET = randomUUID();
process.env.STRIPE_SECRET_KEY = 'sk_test_offline';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_offline';
const schema = 'qa_' + randomUUID().replaceAll('-', '');
process.env.PGOPTIONS = '-c search_path=' + schema + ',public';
const { pool } = gateway('./src/config/database');
const ledger = require('../../ledger-service/src/settlement');
const request = gateway('supertest');
const jwt = gateway('jsonwebtoken');
const stripe = gateway('./src/config/stripe');
const charges = [];
stripe.paymentIntents.create = async (params, options) => {
  charges.push({params, options});
  return { ...params, amount_received: params.amount, id: 'pi_' + params.metadata.internal_payment_id, status: 'succeeded' };
};
const streams = [];
const redis = { eval: async () => 1, get: async () => null, xlen: async () => 0,
  xadd: async (...args) => streams.push(args) };
require.cache[gateway.resolve('./src/config/redis')] = { exports: { redis, healthCheck: async () => true } };
const app = gateway('./src/app');
const [alice, bob, carol] = [randomUUID(), randomUUID(), randomUUID()];
const token = id => 'Bearer ' + jwt.sign({ id }, process.env.JWT_SECRET);
const post = (from, to, amount, key = randomUUID()) => request(app).post('/api/v1/payments')
  .set('Authorization', token(from)).set('Idempotency-Key', key).send({recipientId: to, amount});
const balance = async id => (await pool.query('SELECT balance FROM wallets WHERE user_id=$1', [id])).rows[0].balance;
before(async () => {
  await pool.query('CREATE SCHEMA ' + schema);
  await pool.query(fs.readFileSync(path.resolve(__dirname, '../../scripts/init.sql'), 'utf8'));
  const migration = fs.readFileSync(path.resolve(__dirname, '../../scripts/migrations/002_payment_integrity.sql'), 'utf8');
  await pool.query(migration);
  await pool.query(migration);
  const operations = fs.readFileSync(path.resolve(__dirname, '../../scripts/migrations/003_operations.sql'), 'utf8');
  await pool.query(operations);
  await pool.query(operations);
  await pool.query(fs.readFileSync(path.resolve(__dirname, '../../scripts/migrations/004_recovery.sql'), 'utf8'));
  await pool.query(fs.readFileSync(path.resolve(__dirname, '../../scripts/migrations/005_chargebacks.sql'), 'utf8'));
  for (const id of [alice, bob, carol]) {
    await pool.query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'offline')", [id, id + '@example.test']);
    await pool.query('INSERT INTO wallets(user_id,balance) VALUES($1,$2)', [id, id === bob ? 0 : 100]);
    if (id !== bob) await pool.query(
      "INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status) VALUES(gen_random_uuid(),$1,100,'topup','completed')",[id]);
  }
});
after(async () => {
  await ledger.close();
  await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await pool.end();
});

test('a payment is not charged or transferred at creation', async () => {
  const r = await post(alice, bob, '10.00');
  assert.equal(r.status, 201, r.text);
  assert.deepEqual([await balance(alice), await balance(bob), charges.length, r.body.payment.status],
    ['100.00', '0.00', 0, 'pending']);
});
test('a blocked payment cannot be settled even with a valid-looking event', async () => {
  const r = await post(alice, bob, '5.00');
  const payment_id = r.body.payment.id;
  await pool.query("UPDATE ledger_entries SET status='blocked' WHERE payment_id=$1", [payment_id]);
  await ledger.settle({payment_id, sender_id:alice,recipient_id:bob,amount:'5.00',currency:'USD',fraud_score:'0.01'});
  const row = (await pool.query('SELECT status FROM ledger_entries WHERE payment_id=$1',[payment_id])).rows[0];
  assert.equal(row.status, 'blocked');
});
test('simultaneous retries create one transfer, and another actor cannot replay the response', async () => {
  const key = randomUUID();
  const responses = await Promise.all(Array.from({length: 8}, () => post(carol,bob,'3.00',key)));
  assert.deepEqual(responses.map(r => r.status), Array(8).fill(201));
  assert.equal(new Set(responses.map(r => r.body.payment.id)).size, 1);
  assert.equal((await post(carol,bob,'4.00',key)).status,409);
  const other = await post(alice,bob,'3.00',key);
  assert.notEqual(other.body.payment?.id,responses[0].body.payment.id);
});
test('reject partial, sub-cent, malformed or out-of-range amounts', async () => {
  for (const amount of ['1garbage','0.009',-1,'1e1',true, ['1'], 'Infinity','1000000.00']) {
    assert.equal((await post(carol,bob,amount)).status,400, String(amount));
  }
});

const { processBatch } = gateway('./src/services/outboxDispatcher');
const status = async id => (await pool.query('SELECT status FROM ledger_entries WHERE payment_id=$1',[id])).rows[0].status;
const approve = async id => {
  await pool.query("UPDATE ledger_entries SET status='approved',fraud_score=0 WHERE payment_id=$1",[id]);
  await pool.query("INSERT INTO outbox_events(event_type,payload) VALUES('charge',$1)",[JSON.stringify({paymentId:id})]);
};

test('concurrent dispatch and forged settlement fields cannot double post or redirect funds', async () => {
  const id = (await post(alice,bob,'1.23')).body.payment.id;
  await approve(id);
  await Promise.all([processBatch(), processBatch()]);
  assert.equal(await status(id), 'completed');
  assert.equal(charges.length, 1);
  assert.equal(charges[0].params.amount,123);
  assert.equal(charges[0].options.idempotencyKey,'payment:'+id);
  await processBatch();
  assert.ok(streams.some(args => args[0] === 'ledger:settlements' && args[3] === id));
  const forged = { payment_id:id, recipient_id:carol, amount:'81', sender_id:alice };
  await Promise.all(Array.from({length:10}, () => ledger.settle(forged)));
  assert.equal(await status(id),'settled');
  assert.deepEqual([await balance(alice),await balance(bob),await balance(carol)],['98.77','1.23','100.00']);
  const records = await pool.query('SELECT * FROM settlements WHERE payment_id=$1',[id]);
  assert.equal(records.rowCount,1);
  assert.equal(records.rows[0].fraud_score,'0.000');
  const { recordIntent } = gateway('./src/services/charge');
  await recordIntent(id, {...charges[0].params, id:'pi_'+id, status:'canceled',amount_received:0},true);
  assert.equal(await status(id),'settled');
});

test('dashboard uses posted funds, handles filters and scopes totals to the signed-in user', async () => {
  const flow = '/api/v1/wallets/me/cash-flow';
  const get = (id, path) => request(app).get(path).set('Authorization', token(id)).expect(200);
  await request(app).get(flow).expect(401);
  const totals = async id => (await get(id, flow)).body.days.reduce((sum, day) =>
    [sum[0] + Number(day.incoming), sum[1] + Number(day.outgoing)], [0, 0]);
  assert.deepEqual(await totals(alice), [100, 1.23]);
  assert.deepEqual(await totals(bob), [1.23, 0]);
  assert.deepEqual(await totals(carol), [100, 0]);
  const posted = await get(bob, '/api/v1/payments?direction=received&status=posted');
  assert.deepEqual(posted.body.payments.map(p => p.amount), [1.23]);
  const open = await get(alice, '/api/v1/payments?direction=sent&status=open');
  assert.deepEqual(open.body.payments.map(p => p.amount).sort(), [10, 3]);
  const rejected = await get(alice, '/api/v1/payments?status=unsuccessful');
  assert.deepEqual(rejected.body.payments.map(p => p.status), ['blocked']);
  await request(app).get('/api/v1/payments?direction=unknown').set('Authorization',token(bob)).expect(400);
  await request(app).get('/api/v1/payments?status=open&status=posted').set('Authorization',token(bob)).expect(400);
});

test('competing payments cannot spend the same reserved balance', async () => {
  const pair = await Promise.all([post(carol,alice,60),post(carol,bob,60)]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[201,422]);
  const wallet = await request(app).get('/api/v1/wallets/'+carol).set('Authorization',token(carol));
  assert.equal(wallet.body.wallet.availableBalance,37);
  assert.equal(wallet.body.wallet.balance,100);
});

test('retryable Stripe errors keep funds reserved and declines release them without settlement', async t => {
  const id = (await post(alice,bob,2)).body.payment.id;
  await approve(id);
  const create = t.mock.method(stripe.paymentIntents, 'create', async () => { throw Error('timeout'); });
  await processBatch();
  assert.equal(await status(id),'approved');
  create.mock.mockImplementation(async params => ({...params,id:'pi_declined',status:'requires_payment_method'}));
  await pool.query("UPDATE outbox_events SET next_attempt_at=NOW() WHERE payload->>'paymentId'=$1",[id]);
  await processBatch();
  assert.equal(create.mock.calls[0].arguments[1].idempotencyKey,create.mock.calls[1].arguments[1].idempotencyKey);
  assert.equal(await status(id),'failed');
  await ledger.settle({payment_id:id});
  assert.equal(await balance(bob),'1.23');
});

test('an in-flight intent needs a matching signed success webhook to settle', async t => {
  const id = (await post(alice,bob,2)).body.payment.id;
  await approve(id);
  let intent;
  t.mock.method(stripe.paymentIntents,'create',async params =>
    (intent = {...params,id:'pi_async',status:'processing'}));
  await processBatch();
  assert.equal(await status(id),'processing');
  const send = (changes, signed=true) => {
    const payload = JSON.stringify({ id:'evt_'+randomUUID(),livemode:false,type:'payment_intent.succeeded', data:{object:{
      ...intent, livemode:false,status:'succeeded',amount_received:intent.amount,...changes
    }}});
    const header = stripe.webhooks.generateTestHeaderString({payload,secret:process.env.STRIPE_WEBHOOK_SECRET});
    return request(app).post('/api/v1/webhooks/stripe').type('json')
      .set('stripe-signature',signed ? header : 'bad').send(payload);
  };
  assert.equal((await send({},false)).status,400);
  await send({id:'pi_other'});
  await send({amount:201,amount_received:201});
  assert.equal(await status(id),'processing');
  await Promise.all([send({}),send({})]);
  assert.equal(await status(id),'completed');
  const jobs = await pool.query("SELECT * FROM outbox_events WHERE event_type='settlement' AND payload->>'paymentId'=$1",[id]);
  assert.equal(jobs.rowCount,1);
});

test('invalid request cannot poison a key, and rolled back outbox errors are retryable', async () => {
  const key = randomUUID();
  assert.equal((await post(alice,bob,0,key)).status,400);
  await pool.query("ALTER TABLE outbox_events ADD CONSTRAINT qa_error CHECK (event_type <> 'fraud_check') NOT VALID");
  try {
    assert.equal((await post(alice,bob,4,key)).status,500);
  } finally {
    await pool.query('ALTER TABLE outbox_events DROP CONSTRAINT qa_error');
  }
  assert.equal((await post(alice,bob,4,key)).status,201);
});

test('refresh token rotation is single-use even when two requests race', async () => {
  const refreshToken = randomUUID();
  const hash = require('node:crypto').createHash('sha256').update(refreshToken).digest('hex');
  await pool.query("INSERT INTO refresh_tokens(user_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '1 hour')",[alice,hash]);
  const refresh = () => request(app).post('/api/v1/auth/refresh').send({refreshToken});
  const rs = await Promise.all([refresh(),refresh(),refresh(),refresh()]);
  assert.deepEqual(rs.map(r => r.status).sort(),[200,401,401,401]);
});

test('disabled accounts cannot refresh, read, or initiate payments', async () => {
  const refreshToken = randomUUID();
  const hash = require('node:crypto').createHash('sha256').update(refreshToken).digest('hex');
  await pool.query("INSERT INTO refresh_tokens(user_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '1 hour')",[alice,hash]);
  await pool.query('UPDATE users SET is_active=false WHERE id=$1',[alice]);
  try {
    assert.equal((await post(alice,bob,1)).status,401);
    assert.equal((await request(app).get('/api/v1/payments').set('Authorization',token(alice))).status,401);
    assert.equal((await request(app).post('/api/v1/auth/refresh').send({refreshToken})).status,401);
  } finally {
    await pool.query('UPDATE users SET is_active=true WHERE id=$1',[alice]);
  }
});

test('wallet ownership and duplicate top-ups', async () => {
  const key = randomUUID();
  const topup = id => request(app).post('/api/v1/wallets/'+id+'/topup')
    .set('Authorization',token(bob)).set('Idempotency-Key',key).send({amount:'1.01'});
  assert.equal((await topup(alice)).status,404);
  const results = await Promise.all([topup(bob),topup(bob)]);
  assert.deepEqual(results.map(r=>r.status),[200,200]);
  const wallet = await pool.query('SELECT id FROM wallets WHERE user_id=$1',[bob]);
  assert.equal((await topup(wallet.rows[0].id)).status,200);
  assert.equal(await balance(bob),'2.24');
  const legs = await pool.query(`SELECT p.user_id,p.amount FROM journal_postings p JOIN ledger_entries l USING(payment_id)
    WHERE l.recipient_id=$1 AND l.type='topup' ORDER BY p.amount`, [bob]);
  assert.deepEqual(legs.rows, [{user_id:null,amount:'-1.01'}, {user_id:bob,amount:'1.01'}]);
});

test('reconciliation detects offsetting errors invisible in the global balance', async () => {
  const { reconcile } = require('../../scripts/reconcile_ledger');
  assert.deepEqual(await reconcile(pool),[]);
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('UPDATE wallets SET balance=balance+1 WHERE user_id=$1',[alice]);
    await db.query('UPDATE wallets SET balance=balance-1 WHERE user_id=$1',[carol]);
    const anomalies = await reconcile(db);
    assert.equal(anomalies.length,2);
    assert.ok(anomalies.every(r=>r.issue==='wallet balance mismatch'));
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

test('opposing transfers acquire wallets in the same order and conserve every cent', async () => {
  const a = randomUUID(), b = randomUUID();
  for (const id of [a,b]) {
    await pool.query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'unused')",[id,id+'@example.test']);
    await pool.query('INSERT INTO wallets(user_id,balance) VALUES($1,50)',[id]);
    await pool.query("INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status) VALUES(gen_random_uuid(),$1,50,'topup','completed')",[id]);
  }
  const payments = await Promise.all(Array.from({length:32},(_,i)=>i%2?post(a,b,1.01):post(b,a,1.02)));
  assert.ok(payments.every(r=>r.status===201));
  const ids = payments.map(r=>r.body.payment.id);
  await pool.query("UPDATE ledger_entries SET status='approved', fraud_score=0 WHERE payment_id=ANY($1::uuid[])",[ids]);
  await pool.query(`UPDATE ledger_entries SET status='completed', fraud_score=0,
    stripe_payment_intent_id='pi_'||payment_id WHERE payment_id=ANY($1::uuid[])`,[ids]);
  const results = await Promise.all(ids.concat(ids).map(payment_id=>ledger.settle({payment_id})));
  assert.ok(results.every(Boolean));
  assert.deepEqual([await balance(a),await balance(b)],['50.16','49.84']);
  assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
});

test('registration is atomic, credentials rotate and cross-account reads are denied', async () => {
  const creds = {email:randomUUID()+'@example.test',password:'test-only-1234'};
  const signup = () => request(app).post('/api/v1/auth/register').send(creds);
  const results = await Promise.all([signup(),signup()]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  const login = await request(app).post('/api/v1/auth/login').send(creds);
  assert.equal(login.status,200,login.text);
  const auth = 'Bearer '+login.body.token;
  const own = await request(app).get('/api/v1/wallets/'+login.body.user.id).set('Authorization',auth);
  assert.equal(own.body.wallet.balance,0);
  const other = await request(app).get('/api/v1/wallets/'+alice).set('Authorization',auth);
  assert.equal(other.status,404);
  assert.equal((await request(app).get('/api/v1/payments?limit=-3').set('Authorization',auth)).status,400);
  assert.equal((await request(app).get('/api/v1/payments/invalid').set('Authorization',auth)).status,400);
  const metrics = await request(app).get('/metrics');
  assert.match(metrics.text,/payment_outbox_oldest_due_seconds/);
  assert.ok(!metrics.text.includes(alice));
});

test('expired ambiguous charges are quarantined before a provider retry', async () => {
  const id = (await post(alice, bob, 1)).body.payment.id;
  await approve(id);
  await pool.query("UPDATE outbox_events SET created_at=NOW()-INTERVAL '25 hours' WHERE payload->>'paymentId'=$1 AND event_type='charge'",[id]);
  const before = charges.length;
  // Earlier tests leave more than one batch worth of notifications in the queue.
  for (let batch=0; batch<10; batch++) {
    if (await processBatch() === 0) break;
  }
  const job = await pool.query("SELECT status FROM outbox_events WHERE payload->>'paymentId'=$1 AND event_type='charge'",[id]);
  assert.equal(job.rows[0].status,'failed');
  assert.equal(charges.length,before);
  assert.equal(await status(id),'approved');
});
