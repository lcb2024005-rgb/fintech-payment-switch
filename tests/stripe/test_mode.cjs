// Runs the gateway and ledger code against Stripe's real test-mode API.
// Needs disposable PostgreSQL and a standard or claimable Stripe sandbox key.
// Fraud approval and Redis delivery are supplied here; pipeline.test covers them.
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const root = path.resolve(__dirname, '../..');
const gateway = require('node:module').createRequire(path.join(root, 'gateway/package.json'));

const envFile = path.join(root, '.env');
if (!process.env.STRIPE_SECRET_KEY && fs.existsSync(envFile)) {
  const value = /^STRIPE_SECRET_KEY=(.*)$/m.exec(fs.readFileSync(envFile, 'utf8'))?.[1];
  process.env.STRIPE_SECRET_KEY = (value || '').trim().replace(/^(['"])(.*)\1$/, '$2');
}
if (!/^(?:sk|rkcs)_test_[A-Za-z0-9]{20,}$/.test(process.env.STRIPE_SECRET_KEY || '')) {
  throw Error('Set STRIPE_SECRET_KEY to a standard or claimable Stripe sandbox test key');
}
if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL to a disposable database');
const schema = 'stripe_' + randomUUID().replaceAll('-', '');
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER: 'stripe-test', LOG_LEVEL: 'error',
  STRIPE_WEBHOOK_SECRET: 'whsec_local_' + randomUUID(), JWT_SECRET: randomUUID(),
  DATABASE_URL: process.env.TEST_DATABASE_URL, PGOPTIONS: '-c search_path=' + schema + ',public' });
const { pool } = gateway('./src/config/database');
const ledger = require('../../ledger-service/src/settlement');
const stripe = gateway('./src/config/stripe');
const request = gateway('supertest');
const jwt = gateway('jsonwebtoken');
const redis = { eval: async () => 1, get: async () => null, xlen: async () => 0, xadd: async () => 'ok' };
require.cache[gateway.resolve('./src/config/redis')] = { exports: { redis, healthCheck: async () => true } };
const app = gateway('./src/app');
const { charge } = gateway('./src/services/charge');
const { processRefund } = gateway('./src/services/refund');
const { reconcile } = gateway('./src/services/reconcile');

const run = async (sql, ...args) => (await pool.query(sql, args)).rows;
const entry = async id => (await run('SELECT * FROM ledger_entries WHERE payment_id=$1', id))[0];
const balance = async id => (await run('SELECT balance FROM wallets WHERE user_id=$1', id))[0].balance;
const post = (user, route, data, status) => request(app).post('/api/v1/' + route)
  .set('Authorization', 'Bearer ' + jwt.sign({ id: user }, process.env.JWT_SECRET))
  .set('Idempotency-Key', randomUUID()).send(data).expect(status);

async function person(funds) {
  const id = randomUUID();
  await run("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'na')", id, id + '@example.test');
  await run('INSERT INTO wallets(user_id) VALUES ($1)', id);
  if (funds) await post(id, 'wallets/' + id + '/topup', { amount: funds }, 200);
  return id;
}
async function pay(from, to, amount) {
  const { body } = await post(from, 'payments', { recipientId: to, amount }, 201);
  await run("UPDATE ledger_entries SET status='approved',fraud_score=0 WHERE payment_id=$1", body.payment.id);
  return body.payment.id;
}
// The adapter always uses Stripe's Visa test card. Swap only that field, so the
// request still goes to Stripe and Stripe decides the outcome.
async function withCard(card, work) {
  const { create } = stripe.paymentIntents;
  stripe.paymentIntents.create = (params, options) =>
    create.call(stripe.paymentIntents, { ...params, payment_method: card }, options);
  try { return await work(); } finally { stripe.paymentIntents.create = create; }
}
async function refundUntilFinal(id) {
  let polls = 0;
  for (;; polls++) {
    try { await processRefund(id); return polls; } catch (err) {
      if (!/Awaiting/.test(err.message) || polls >= 60) throw err;
      await sleep(Math.min(5000,1000+polls*1000));
    }
  }
}

const results = [];
let failed = false;
async function check(name, work) {
  const started = Date.now();
  try {
    const detail = await work();
    results.push([name, 'Pass', detail, Date.now() - started]);
  } catch (err) {
    failed = true;
    // Provider messages can quote part of a key.
    const message = String(err.message).split('\n')[0].replace(/(?:sk|rkcs|rk|pk|whsec)_\S+/g, '[key]');
    results.push([name, '**Fail**', message.replaceAll('|', '/'), Date.now() - started]);
  }
  console.log(results.at(-1).slice(0, 3).join(' · '));
}

async function main() {
  await run('CREATE SCHEMA ' + schema);
  for (const file of ['init.sql', 'migrations/003_operations.sql', 'migrations/004_recovery.sql', 'migrations/005_chargebacks.sql']) {
    await pool.query(fs.readFileSync(path.join(root, 'scripts', file), 'utf8'));
  }
  const alice = await person('100.00');
  const bob = await person();
  let id, intent;

  await check('Successful card payment settles once', async () => {
    id = await pay(alice, bob, '12.34');
    await charge(id);
    intent = await stripe.paymentIntents.retrieve((await entry(id)).stripe_payment_intent_id);
    assert.deepEqual([intent.status, intent.amount_received, intent.currency, intent.livemode], ['succeeded', 1234, 'usd', false]);
    assert.equal(intent.metadata.internal_payment_id, id);
    await Promise.all([ledger.settle({ payment_id: id }), ledger.settle({ payment_id: id })]);
    assert.deepEqual([await balance(alice), await balance(bob)], ['87.66', '12.34']);
    return 'Stripe confirmed $12.34 and wallets moved by $12.34';
  });

  await check('Lost reply is retried without a second charge', async () => {
    const lost = await pay(alice, bob, '2.00');
    const close = process.env.STRIPE_CLI
      ? await require('./listener.cjs').listen(app,gateway('./src/config')) : null;
    // Let Stripe commit, then lose the transport response before the gateway
    // can persist it. No database history is rewritten for this drill.
    const { create } = stripe.paymentIntents;
    let first;
    stripe.paymentIntents.create = async (...args) => {
      first = (await create.apply(stripe.paymentIntents, args)).id;
      throw Error('Injected lost reply');
    };
    try {
      await assert.rejects(charge(lost), /Injected lost reply/);
      assert.ok(first);
      assert.equal((await entry(lost)).status, 'approved');
      if (close) {
        // Withhold the retry until the actual forwarded event is durably in the inbox.
        let callbacks;
        for (let i = 0; i < 60; i++) {
          callbacks = await run(`SELECT outcome FROM provider_callbacks
            WHERE payment_id=$1 AND intent_id=$2 AND amount_cents=200`,lost,first);
          if (callbacks.length) break;
          await sleep(500);
        }
        assert.deepEqual(callbacks,[{outcome:'completed'}],'Missing or duplicate forwarded Stripe event');
        assert.equal((await entry(lost)).status,'approved');
      }
    } finally {
      stripe.paymentIntents.create = create;
      if (close) await close();
    }
    await charge(lost);
    assert.equal((await entry(lost)).stripe_payment_intent_id, first);
    assert.ok(await ledger.settle({ payment_id: lost }));
    return close ? 'Stripe CLI delivered a signed event before retry. Same intent returned and settled once'
      : 'Same PaymentIntent returned for the repeated request';
  });

  await check('Declined card releases the reservation', async () => {
    const before = await balance(alice);
    const declined = await pay(alice, bob, '3.00');
    await withCard('pm_card_chargeDeclined', () => charge(declined));
    assert.equal((await entry(declined)).status, 'failed');
    await ledger.settle({ payment_id: declined });
    assert.equal(await balance(alice), before);
    return 'Stripe declined the charge and no funds moved';
  });

  await check('Partial and final refunds match Stripe', async () => {
    for (const amount of ['5.00', '7.34']) {
      const { body } = await post(bob, 'payments/' + id + '/refunds', { amount, reason: 'Test' }, 202);
      await refundUntilFinal(body.refund.id);
      assert.ok(await ledger.settle({ payment_id: body.refund.id }));
    }
    await post(bob, 'payments/' + id + '/refunds', { amount: '0.01', reason: 'Too much' }, 409);
    const { data } = await stripe.refunds.list({ payment_intent: intent.id });
    assert.deepEqual(data.map(r => r.amount).sort(), [500, 734]);
    return '$5.00 + $7.34 returned and a further $0.01 rejected';
  });

  await check('Delayed refund is polled to completion', async () => {
    const slow = await pay(alice, bob, '4.00');
    await withCard('pm_card_pendingRefund', () => charge(slow));
    assert.ok(await ledger.settle({ payment_id: slow }));
    const { body } = await post(bob, 'payments/' + slow + '/refunds', { amount: '4.00', reason: 'Slow' }, 202);
    const polls = await refundUntilFinal(body.refund.id);
    assert.ok(await ledger.settle({ payment_id: body.refund.id }));
    return polls ? 'Pending first, final after ' + polls + ' poll(s)' : 'Stripe finished it on the first request';
  });

  await check('Genuine Stripe event body is accepted by the webhook', async () => {
    let event;
    for (let i = 0; i < 10 && !event; i++) {
      const { data } = await stripe.events.list({ type: 'payment_intent.succeeded', limit: 20 });
      event = data.find(e => e.data.object.id === intent.id);
      if (!event) await sleep(1000);
    }
    assert.ok(event, 'Stripe did not list the event');
    const payload = JSON.stringify(event);
    const send = signature => request(app).post('/api/v1/webhooks/stripe').type('json')
      .set('stripe-signature', signature).send(payload);
    await send(stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET })).expect(200);
    await send('t=1,v1=bad').expect(400);
    assert.equal((await entry(id)).status, 'settled');
    return 'Replay left the settlement unchanged and the bad signature was rejected';
  });

  await check('Ledger reconciles', async () => {
    assert.deepEqual(await reconcile(pool), []);
    return 'No mismatches';
  });
}

main().catch(err => { failed = true; console.error(err.message.replace(/(?:sk|rkcs|rk|pk|whsec)_\S+/g, '[key]')); }).finally(async () => {
  await ledger.close();
  await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await pool.end();
  if (process.env.REPORT && results.length && !failed) {
    fs.writeFileSync(process.env.REPORT, `# Stripe test-mode results

Generated by \`tests/stripe/test_mode.cjs\` on ${new Date().toISOString().slice(0, 10)} against Stripe's test API with \`stripe\` ${JSON.parse(fs.readFileSync(path.join(root, 'gateway/node_modules/stripe/package.json'), 'utf8')).version}. No real money moved.

| Check | Result | Evidence | Time |
| --- | --- | --- | --- |
${results.map(([name, result, detail, ms]) => `| ${name} | ${result} | ${detail} | ${(ms / 1000).toFixed(1)} s |`).join('\n')}

## Scope

- Stripe handled every PaymentIntent and refund. PostgreSQL, the gateway and the settlement code were real.
- Fraud approval and Redis delivery were supplied by the script. The pipeline test covers them.
- ${process.env.STRIPE_CLI ? 'Stripe CLI forwarded a signed success event to the loopback gateway while the charge response was missing.' : 'The CLI event listener was disabled.'} The replay test signed a separate event locally. Public webhook delivery was outside this test.
- A refund that Stripe first reports as successful and later reverses is not handled.
`);
  }
  process.exitCode = failed ? 1 : 0;
});
