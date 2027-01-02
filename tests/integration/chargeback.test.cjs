// Issuer chargebacks, late refund failures, provider reconciliation and database
// roles. Only the Stripe client is replaced. Requires disposable PostgreSQL.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const gateway = require('node:module').createRequire(path.join(root, 'gateway/package.json'));
const schema = 'chargeback_' + randomUUID().replaceAll('-', '');
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL');
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER: 'stripe-test', LOG_LEVEL: 'error',
  STRIPE_SECRET_KEY: 'sk_test_offline', STRIPE_WEBHOOK_SECRET: 'whsec_offline', JWT_SECRET: randomUUID(),
  DATABASE_URL: process.env.TEST_DATABASE_URL, PGOPTIONS: '-c search_path=' + schema + ',public' });
const { pool } = gateway('./src/config/database');
const ledger = require('../../ledger-service/src/settlement');
const request = gateway('supertest');
const stripe = gateway('./src/config/stripe');
const redis = { eval: async () => 1, get: async () => null, xlen: async () => 0, xadd: async () => 'ok' };
require.cache[gateway.resolve('./src/config/redis')] = { exports: { redis, healthCheck: async () => true } };
const app = gateway('./src/app');
const { processBatch } = gateway('./src/services/outboxDispatcher');
const { snapshot } = gateway('./src/services/operations');
const { reconcile } = gateway('./src/services/reconcile');
const { reconcileProvider } = gateway('./src/services/providerReconcile');
const run = (sql, ...args) => pool.query(sql, args);
const one = async (sql, ...args) => (await run(sql, ...args)).rows[0];
const auth = id => 'Bearer ' + gateway('jsonwebtoken').sign({ id }, process.env.JWT_SECRET);

// Provider state, keyed by ID. Lists honour nothing except the object type.
const remote = { paymentIntents: new Map(), refunds: new Map(), disputes: new Map() };
for (const [name, store] of Object.entries(remote)) {
  stripe[name].retrieve = async id => {
    if (!store.has(id)) throw Object.assign(Error('No such object'), { code: 'resource_missing' });
    return store.get(id);
  };
  stripe[name].list = () => [...store.values()];
}
stripe.refunds.create = async () => { throw Error('A chargeback must never create a refund'); };

async function user(balance = 0) {
  const id = randomUUID();
  await run("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'na')", id, id + '@test.test');
  await run('INSERT INTO wallets(user_id,balance) VALUES ($1,$2)', id, balance);
  if (balance) await run(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
    VALUES(gen_random_uuid(),$1,$2,'topup','completed')`, id, balance);
  return id;
}
async function settled(from, to, amount = 50, post = true) {
  const id = randomUUID(), intent = 'pi_' + randomUUID().replaceAll('-', '');
  await run(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,metadata)
    VALUES ($1,$2,$3,$4,'payment','{"flow":"v2","provider":"stripe-test"}')`, id, from, to, amount);
  await run("UPDATE ledger_entries SET status='approved',fraud_score=0.12 WHERE payment_id=$1", id);
  await run("UPDATE ledger_entries SET status='completed',stripe_payment_intent_id=$2 WHERE payment_id=$1", id, intent);
  if (post) assert.equal(await ledger.settle({ payment_id: id }), true);
  remote.paymentIntents.set(intent, { id: intent, status: 'succeeded', currency: 'usd', amount_received: amount * 100,
    created: Date.now() / 1000, metadata: { internal_payment_id: id } });
  return { id, intent };
}
const dispute = (intent, amount = 5000, status = 'needs_response') => {
  const item = { id: 'dp_' + randomUUID().replaceAll('-', ''), payment_intent: intent, amount, status, currency: 'usd',
    livemode: false, reason: 'fraudulent', evidence_details: { due_by: 1900000000 } };
  remote.disputes.set(item.id, item);
  return item;
};
const webhook = (type, object, livemode = false) => {
  const payload = JSON.stringify({ id: 'evt_' + randomUUID(), object: 'event', type, livemode, data: { object } });
  return request(app).post('/api/v1/webhooks/stripe').set('Content-Type', 'application/json')
    .set('Stripe-Signature', stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_offline' })).send(payload);
};
const work = async () => {
  await run("UPDATE outbox_events SET next_attempt_at=now() WHERE event_type='refund' AND status='pending'");
  await processBatch('charges');
};
const item = id => one('SELECT * FROM chargebacks WHERE id=$1', id);
const balances = async (...ids) => Promise.all(ids.map(async id => (await one('SELECT balance FROM wallets WHERE user_id=$1', id)).balance));
const clean = async () => assert.deepEqual((await reconcile(pool)).filter(x => x.issue !== 'missing settlement job'), []);

before(async () => {
  await run('CREATE SCHEMA ' + schema);
  for (const file of ['init.sql', 'migrations/003_operations.sql', 'migrations/004_recovery.sql',
    'migrations/005_chargebacks.sql', 'migrations/006_service_roles.sql', 'migrations/006_service_roles.sql']) {
    await run(readFileSync(path.join(root, 'scripts', file), 'utf8'));
  }
});
beforeEach(() => { for (const store of Object.values(remote)) store.clear(); });
after(async () => {
  for (const role of ['switch_gateway', 'switch_fraud', 'switch_ledger']) {
    await run(`REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${role}`);
  }
  await run('DROP SCHEMA ' + schema + ' CASCADE');
  await Promise.all([pool.end(), ledger.close()]);
});

test('a lost chargeback holds the money, then returns it to the payer exactly once', async () => {
  const payer = await user(100), merchant = await user();
  const { id, intent } = await settled(payer, merchant);
  const d = dispute(intent);
  await webhook('charge.dispute.created', d).expect(200);
  await webhook('charge.dispute.created', d).expect(200);
  await Promise.all([work(), work()]);
  assert.equal((await one('SELECT count(*)::int AS n FROM chargebacks WHERE payment_id=$1', id)).n, 1);
  assert.deepEqual(await balances(payer, merchant), ['50.00', '50.00']);
  const wallet = await request(app).get('/api/v1/wallets/' + merchant).set('Authorization', auth(merchant)).expect(200);
  assert.equal(wallet.body.wallet.availableBalance, 0);
  const detail = await request(app).get('/api/v1/payments/' + id).set('Authorization', auth(merchant)).expect(200);
  assert.equal(detail.body.payment.chargeback, 'open');
  assert.equal(detail.body.payment.refundable, '0.00');
  // The merchant cannot refund money the issuer is already claiming.
  await request(app).post('/api/v1/payments/' + id + '/refunds').set('Authorization', auth(merchant))
    .set('Idempotency-Key', randomUUID()).send({ amount: '1.00', reason: 'again' }).expect(409);
  // Weeks of waiting is normal and must not raise a stalled payment alert.
  await clean();
  d.status = 'lost';
  await webhook('charge.dispute.closed', d).expect(200);
  await Promise.all([processBatch('charges'), processBatch('charges')]);
  const { hold_id: hold, status } = await item(d.id);
  assert.equal(status, 'lost');
  await Promise.all([ledger.settle({ payment_id: hold }), ledger.settle({ payment_id: hold })]);
  const legs = await run('SELECT user_id,amount FROM journal_postings WHERE payment_id=$1 ORDER BY amount', hold);
  assert.deepEqual(legs.rows, [{user_id:merchant,amount:'-50.00'}, {user_id:payer,amount:'50.00'}]);
  assert.deepEqual(await balances(payer, merchant), ['100.00', '0.00']);
  await work();
  assert.deepEqual(await balances(payer, merchant), ['100.00', '0.00']);
  await clean();
});

test('a won chargeback releases the hold', async () => {
  const payer = await user(100), merchant = await user();
  const d = dispute((await settled(payer, merchant)).intent, 2000);
  await webhook('charge.dispute.created', d).expect(200);
  await work();
  d.status = 'won';
  await work();
  assert.equal((await item(d.id)).status, 'won');
  assert.equal((await run('SELECT * FROM journal_entries WHERE payment_id=$1', (await item(d.id)).hold_id)).rowCount, 0);
  const wallet = await request(app).get('/api/v1/wallets/' + merchant).set('Authorization', auth(merchant)).expect(200);
  assert.equal(wallet.body.wallet.availableBalance, 50);
  await clean();
});

test('a spent balance raises an alert and is held once the merchant has funds', async () => {
  const payer = await user(100), merchant = await user(), other = await user(80);
  const { intent } = await settled(payer, merchant);
  await settled(merchant, other, 40);
  const d = dispute(intent, 5000, 'lost');
  await webhook('charge.dispute.created', d).expect(200);
  await work();
  const waiting = await item(d.id);
  assert.deepEqual([waiting.status, waiting.problem], ['open', 'insufficient_funds']);
  assert.match((await snapshot()).alerts.join(), /1 chargebacks without enough money/);
  await settled(other, merchant, 45);
  await work();
  const closed = await item(d.id);
  assert.deepEqual([closed.status, closed.problem], ['lost', null]);
  assert.equal(await ledger.settle({ payment_id: closed.hold_id }), true);
  assert.deepEqual(await balances(payer, merchant), ['100.00', '5.00']);
  await clean();
});

test('a chargeback that beats the ledger waits for the original posting', async () => {
  const payer = await user(100), merchant = await user();
  const { id, intent } = await settled(payer, merchant, 50, false);
  const d = dispute(intent);
  await webhook('charge.dispute.created', d).expect(200);
  await work();
  assert.equal((await one('SELECT count(*)::int AS n FROM ledger_entries WHERE original_payment_id=$1', id)).n, 0);
  await ledger.settle({ payment_id: id });
  await work();
  assert.equal((await one('SELECT status FROM ledger_entries WHERE original_payment_id=$1', id)).status, 'approved');
});

test('inquiries, live events, strangers and altered amounts never touch a wallet', async () => {
  const payer = await user(100), merchant = await user();
  const { intent } = await settled(payer, merchant);
  await webhook('charge.dispute.created', dispute(intent, 5000, 'warning_needs_response')).expect(200);
  await webhook('charge.dispute.created', dispute(intent), true).expect(200);
  await webhook('charge.dispute.created', { ...dispute(intent), livemode: true }).expect(200);
  await webhook('charge.dispute.created', dispute('pi_unknown')).expect(200);
  const count = async () => (await one(`SELECT count(*)::int AS n FROM chargebacks c JOIN ledger_entries e USING(payment_id)
    WHERE e.stripe_payment_intent_id=$1`, intent)).n;
  assert.equal(await count(), 0);
  const d = dispute(intent);
  await webhook('charge.dispute.created', { ...d, amount: 100 }).expect(200);
  await work();
  assert.equal((await one('SELECT count(*)::int AS n FROM ledger_entries WHERE metadata->>\'chargeback\'=$1', d.id)).n, 0);
});

test('provider reconciliation finds each kind of difference once and an independent operator resolves it', async () => {
  await run('DELETE FROM chargebacks');
  const payer = await user(1000), merchant = await user(), operator = await user();
  await run('UPDATE users SET is_operator=true WHERE id=ANY($1)', [operator, merchant]);
  const from = new Date();
  const good = await settled(payer, merchant), short = await settled(payer, merchant), gone = await settled(payer, merchant);
  remote.paymentIntents.get(short.intent).amount_received = 4999;
  remote.paymentIntents.delete(gone.intent);
  const add = (id, paymentId, created = Date.now() / 1000) => remote.paymentIntents.set(id, { id, status: 'succeeded',
    currency: 'usd', amount_received: 5000, created, metadata: { internal_payment_id: paymentId } });
  add('pi_twice', good.id);
  add('pi_stranger', randomUUID());
  remote.paymentIntents.set('pi_other_app', { id: 'pi_other_app', status: 'succeeded', metadata: {} });
  const blocked = randomUUID();
  await run(`INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,metadata)
    VALUES ($1,$2,$3,50,'payment','{"flow":"v2","provider":"stripe-test"}')`, blocked, payer, merchant);
  await run("UPDATE ledger_entries SET status='blocked',fraud_score=0.99,metadata=metadata||'{\"blockReason\":\"fraud_score\"}' WHERE payment_id=$1", blocked);
  add('pi_blocked', blocked);
  // The refund settled here, and its bank returned it later.
  const refund = randomUUID();
  await run(`INSERT INTO ledger_entries(payment_id,original_payment_id,sender_id,recipient_id,amount,type,status,metadata)
    VALUES ($1,$2,$3,$4,5,'refund','approved','{"flow":"v2","provider":"stripe-test"}')`, refund, good.id, merchant, payer);
  await run("UPDATE ledger_entries SET status='completed',provider_refund_id='re_late' WHERE payment_id=$1", refund);
  await ledger.settle({ payment_id: refund });
  const late = { id: 're_late', status: 'failed', currency: 'usd', amount: 500, created: Date.now() / 1000, metadata: { refundId: refund } };
  remote.refunds.set('re_late', late);
  await webhook('refund.failed', late).expect(200);
  // No webhook arrived for this case.
  const missed = dispute(good.intent, 1000);

  const { findings } = await reconcileProvider({ from });
  assert.deepEqual(findings.map(x => [x.kind, x.reference]).sort(), [['amount_mismatch', short.intent],
    ['charged_but_not_paid', 'pi_blocked'], ['duplicate_charge', 'pi_twice'], ['missing_at_provider', gone.intent],
    ['refund_failed_after_posting', 're_late'], ['unknown_payment', 'pi_stranger']].sort());
  assert.equal((await item(missed.id)).status, 'open');
  await reconcileProvider({ from });
  const list = await request(app).get('/api/v1/admin/provider-exceptions').set('Authorization', auth(operator)).expect(200);
  assert.equal(list.body.exceptions.length, 6);
  const resolve = (who, id, note = 'Checked with the provider') => request(app)
    .post('/api/v1/admin/provider-exceptions/' + id + '/resolve').set('Authorization', auth(who))
    .set('Idempotency-Key', randomUUID()).send({ note });
  const { id } = list.body.exceptions.find(x => x.reference === 're_late');
  await resolve(payer, id).expect(403);
  await resolve(merchant, id).expect(403);
  await resolve(operator, id, ' ').expect(400);
  await resolve(operator, id).expect(200);
  await resolve(operator, id).expect(409);
  await reconcileProvider({ from });
  assert.match((await snapshot()).alerts.join(), /5 differences from provider records/);
  const cases = await request(app).get('/api/v1/admin/chargebacks').set('Authorization', auth(operator)).expect(200);
  assert.equal(cases.body.chargebacks[0].id, missed.id);
  // A report never moves money.
  assert.deepEqual(await balances(payer, merchant), ['855.00', '145.00']);
});

test('each service role can do its own job and nothing that forges money', async () => {
  const payer = await user(100), merchant = await user();
  const { id } = await settled(payer, merchant, 50, false);
  const as = async (role, sql, ...args) => {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SET LOCAL ROLE ' + role);
      const result = await db.query(sql, args);
      await db.query('SET CONSTRAINTS ALL IMMEDIATE');
      return result;
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  };
  const denied = (role, sql, ...args) => assert.rejects(as(role, sql, ...args), { code: '42501' }, role + ': ' + sql);
  const forge = `INSERT INTO settlements(payment_id,sender_id,recipient_id,amount,fraud_score)
    SELECT payment_id,sender_id,recipient_id,amount,fraud_score FROM ledger_entries WHERE payment_id=$1`;
  await denied('switch_gateway', forge, id);
  await denied('switch_fraud', forge, id);
  assert.equal((await as('switch_ledger', forge, id)).rowCount, 1);
  await assert.rejects(as('switch_gateway', "UPDATE ledger_entries SET status='settled' WHERE payment_id=$1", id),
    /Missing matching settlement/);
  await denied('switch_gateway', 'UPDATE users SET is_operator=true WHERE id=$1', payer);
  await denied('switch_gateway', 'INSERT INTO payment_reviewers(user_id) VALUES ($1)', payer);
  await denied('switch_gateway', 'UPDATE ledger_entries SET amount=1 WHERE payment_id=$1', id);
  await denied('switch_fraud', 'UPDATE wallets SET balance=1 WHERE user_id=$1', payer);
  await denied('switch_fraud', 'SELECT balance FROM wallets');
  for (const role of ['switch_fraud', 'switch_ledger']) {
    await denied(role, 'SELECT password_hash FROM users');
    await denied(role, 'SELECT 1 FROM refresh_tokens');
  }
  await denied('switch_ledger', 'UPDATE ledger_entries SET fraud_score=0 WHERE payment_id=$1', id);
  for (const role of ['switch_gateway', 'switch_fraud', 'switch_ledger']) {
    await denied(role, 'DELETE FROM payment_events');
    for (const table of ['ledger_accounts','journal_entries','postings']) {
      await denied(role, 'INSERT INTO ' + table + ' DEFAULT VALUES');
      await denied(role, 'SELECT * FROM ' + table);
    }
  }
  await denied('switch_fraud', 'SELECT * FROM journal_postings');
});

test('paying a merchant does not wait for that merchant\'s wallet lock', async () => {
  const payer = await user(100), merchant = await user();
  const send = to => request(app).post('/api/v1/payments').set('Authorization', auth(payer))
    .set('Idempotency-Key', randomUUID()).send({ recipientId: to, amount: '1.00' });
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT 1 FROM wallets WHERE user_id=$1 FOR UPDATE', [merchant]);
    await send(merchant).timeout(3000).expect(201);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
  await run('UPDATE users SET is_active=false WHERE id=$1', merchant);
  await send(merchant).expect(404);
  await send(randomUUID()).expect(404);
});
