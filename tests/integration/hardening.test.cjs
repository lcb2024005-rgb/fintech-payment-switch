// Regression tests for defects found while reviewing the operations release.
// Uses a disposable schema. The session time zone is deliberately not UTC.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const gateway = require('node:module').createRequire(path.join(root, 'gateway/package.json'));
const schema = 'hardening_' + randomUUID().replaceAll('-', '');
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL');
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER: 'stripe-test',
  STRIPE_SECRET_KEY: 'sk_test_offline', STRIPE_WEBHOOK_SECRET: 'whsec_offline', JWT_SECRET: randomUUID(),
  DATABASE_URL: process.env.TEST_DATABASE_URL,
  PGOPTIONS: '-c search_path=' + schema + ',public -c timezone=Asia/Kolkata' });
const { pool } = gateway('./src/config/database');
const ledger = require('../../ledger-service/src/settlement');
const request = gateway('supertest');
const stripe = gateway('./src/config/stripe');
const jwt = gateway('jsonwebtoken');
const redis = { eval: async () => 1, get: async () => null, xlen: async () => 0, xadd: async () => 'ok' };
require.cache[gateway.resolve('./src/config/redis')] = { exports: { redis, healthCheck: async () => true } };
const app = gateway('./src/app');
const { processBatch } = gateway('./src/services/outboxDispatcher');
const { snapshot } = gateway('./src/services/operations');
const { reconcile } = gateway('./src/services/reconcile');
const auth = id => 'Bearer ' + jwt.sign({ id }, process.env.JWT_SECRET);
const get = (user, route) => request(app).get('/api/v1/' + route).set('Authorization', auth(user)).expect(200);
const write = (user, route, data) => request(app).post('/api/v1/' + route)
  .set('Authorization', auth(user)).set('Idempotency-Key', randomUUID()).send(data);
const run = (sql, ...args) => pool.query(sql, args);
const status = async id => (await run('SELECT status FROM ledger_entries WHERE payment_id=$1', id)).rows[0].status;

async function user(balance = 0) {
  const id = randomUUID();
  await run("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'na')", id, id + '@test.test');
  await run('INSERT INTO wallets(user_id,balance) VALUES ($1,$2)', id, balance);
  if (balance) await run(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
    VALUES(gen_random_uuid(),$1,$2,'topup','completed')`, id, balance);
  return id;
}

async function payment(from, to, state, intent) {
  const id = randomUUID();
  await run(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,metadata)
    VALUES ($1,$2,$3,50,'payment','{"flow":"v2","provider":"stripe-test"}')`,id,from,to);
  await run("UPDATE ledger_entries SET status='approved',fraud_score=0.12 WHERE payment_id=$1",id);
  await run("UPDATE ledger_entries SET status=$2,stripe_payment_intent_id=$3 WHERE payment_id=$1",id,state,intent);
  return id;
}

async function expiredJob(type, id) {
  await run("DELETE FROM outbox_events WHERE payload->>'paymentId'=$1", id);
  const { rows: [job] } = await run(
    `INSERT INTO outbox_events(event_type,payload,created_at) VALUES($1,$2,now()-interval '30 hours') RETURNING id`,
    type, JSON.stringify({ paymentId: id }));
  await processBatch();
  return (await run('SELECT status FROM outbox_events WHERE id=$1', job.id)).rows[0].status;
}

before(async () => {
  await run('CREATE SCHEMA ' + schema);
  for (const file of ['init.sql', 'migrations/003_operations.sql', 'migrations/004_recovery.sql', 'migrations/005_chargebacks.sql']) {
    await run(readFileSync(path.join(root, 'scripts', file), 'utf8'));
  }
});
after(async () => {
  await ledger.close();
  await run('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await pool.end();
});

test('a refund the provider already acknowledged is still polled after the retry window', async t => {
  const from = await user(100), to = await user();
  const id = await payment(from, to, 'completed', 'pi_' + randomUUID());
  assert.ok(await ledger.settle({ payment_id: id }));
  const { body: { refund } } = await write(to, 'payments/' + id + '/refunds', { amount: '50.00', reason: 'Return' }).expect(202);
  let reply;
  const create = t.mock.method(stripe.refunds, 'create', async params =>
    (reply = { ...params, id: 're_slow', currency: 'usd', status: 'pending' }));
  await processBatch();
  assert.equal(await status(refund.id), 'processing');
  t.mock.method(stripe.refunds, 'retrieve', async () => ({ ...reply, status: 'succeeded' }));
  assert.equal(await expiredJob('refund', refund.id), 'processed');
  assert.equal(await status(refund.id), 'completed');
  assert.equal(create.mock.callCount(), 1);
});

test('an expired charge with a bound intent is retrieved, never recreated', async t => {
  const id = await payment(await user(100), await user(), 'processing', 'pi_slow');
  const create = t.mock.method(stripe.paymentIntents, 'create', async () => { throw Error('must not create'); });
  t.mock.method(stripe.paymentIntents, 'retrieve', async () => ({ id: 'pi_slow', amount: 5000, amount_received: 5000,
    currency: 'usd', status: 'succeeded', metadata: { internal_payment_id: id } }));
  assert.equal(await expiredJob('charge', id), 'processed');
  assert.equal(await status(id), 'completed');
  assert.equal(create.mock.callCount(), 0);
});

test('an expired refund without provider evidence is quarantined, not submitted again', async t => {
  const from = await user(100), to = await user();
  const id = await payment(from, to, 'completed', 'pi_' + randomUUID());
  assert.ok(await ledger.settle({ payment_id: id }));
  const { body: { refund } } = await write(to, 'payments/' + id + '/refunds', { amount: '1.00', reason: 'Return' }).expect(202);
  const create = t.mock.method(stripe.refunds, 'create', async () => { throw Error('must not create'); });
  assert.equal(await expiredJob('refund', refund.id), 'failed');
  assert.equal(create.mock.callCount(), 0);
  assert.equal(await status(refund.id), 'approved');
  await run('DELETE FROM outbox_events');
});

test('cash flow starts at UTC midnight whatever the database session time zone', async () => {
  const id = await user();
  await run(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status,created_at)
    SELECT gen_random_uuid(),$1,n,'topup','completed',
      (((now() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC') + make_interval(hours => h)
    FROM (VALUES (1,-3),(2,1)) AS t(n,h)`, id);
  const { days } = (await get(id, 'wallets/me/cash-flow')).body;
  assert.deepEqual(days.map(d => d.incoming), ['2.00']);
});

test('finished legacy payments do not raise a permanent stalled alert', async () => {
  await run(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,status,created_at)
    VALUES (gen_random_uuid(),$1,$2,1,'payment','completed',now()-interval '90 days')`, await user(), await user());
  assert.equal((await snapshot()).stalled, 0);
  const issues = (await reconcile(pool)).map(row => row.issue);
  assert.ok(issues.includes('legacy or unsupported entry'));
  assert.ok(!issues.includes('stalled payment'));
});

test('a signed webhook larger than the 10 KB API limit is accepted', async () => {
  const payload = JSON.stringify({ type: 'payment_intent.created', data: { object: { note: 'x'.repeat(20000) } } });
  const send = signature => request(app).post('/api/v1/webhooks/stripe').type('json')
    .set('stripe-signature', signature).send(payload);
  await send(stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_offline' })).expect(200);
  await send('bad').expect(400);
  await write(await user(), 'payments', { description: 'x'.repeat(20000) }).expect(413);
});

test('funds cannot be sent to a disabled account', async () => {
  const from = await user(100), to = await user();
  await run('UPDATE users SET is_active=false WHERE id=$1', to);
  await write(from, 'payments', { recipientId: to, amount: '1.00' }).expect(404);
  await run('UPDATE users SET is_active=true WHERE id=$1', to);
  await write(from, 'payments', { recipientId: to, amount: '1.00' }).expect(201);
});

test('signing out revokes the refresh token and can be repeated', async () => {
  const post = (route, data) => request(app).post('/api/v1/auth/' + route).send(data);
  const { body: { refreshToken } } = await post('register',
    { email: randomUUID() + '@test.test', password: randomUUID() }).expect(201);
  await post('logout', {}).expect(400);
  await post('logout', { refreshToken }).expect(200);
  await post('logout', { refreshToken }).expect(200);
  await post('refresh', { refreshToken }).expect(401);
});
