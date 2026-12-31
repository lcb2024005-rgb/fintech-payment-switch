// Requires disposable PostgreSQL and Redis 7. Runs the real Python consumer,
// Node gateway and ledger worker with only the Stripe SDK call stubbed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const gateway = createRequire(path.join(root, 'gateway/package.json'));
const ledger = createRequire(path.join(root, 'ledger-service/package.json'));
const schema = 'qa_' + randomUUID().replaceAll('-', '');
const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;
if (!TEST_DATABASE_URL || !TEST_REDIS_URL) throw Error('Set TEST_DATABASE_URL and TEST_REDIS_URL');
Object.assign(process.env, {
  NODE_ENV:'test', PAYMENT_PROVIDER:process.env.TEST_PROVIDER || 'stripe-test', DATABASE_URL:TEST_DATABASE_URL, REDIS_URL:TEST_REDIS_URL,
  PGOPTIONS:'-c search_path='+schema+',public', LEDGER_BLOCK_MS:'250',
  FRAUD_STREAM_NAME:schema+':fraud', LEDGER_STREAM_NAME:schema+':ledger',
  DLQ_STREAM_NAME:schema+':dlq', AUTO_BLOCK_IP:'false', FALLBACK_THRESHOLD:'0.55',
  JWT_SECRET:randomUUID(), STRIPE_SECRET_KEY:'sk_test_offline',
});
if (process.env.TEST_REDIS_EMULATOR === '1') {
  // The optional emulator lacks INFO, used by ioredis for its startup check.
  for (const loader of [gateway, ledger]) {
    const Redis = loader('ioredis');
    require.cache[loader.resolve('ioredis')].exports = class extends Redis {
      constructor(url, opts) { super(url, {...opts, enableReadyCheck:false}); }
      async quit() { this.disconnect(); }
    };
  }
}
const { pool } = gateway('./src/config/database');
const { redis } = gateway('./src/config/redis');
const { processBatch } = gateway('./src/services/outboxDispatcher');
const consumer = ledger('./src/consumer');
const settlement = ledger('./src/settlement');
const app = gateway('./src/app');
const request = gateway('supertest');
const stripe = gateway('./src/config/stripe');

test('HTTP → fraud worker → provider → ledger, with approved and blocked payments', {timeout:60000}, async () => {
  const sender = randomUUID(), recipient = randomUUID();
  const token = gateway('jsonwebtoken').sign({id:sender},process.env.JWT_SECRET);
  const charges = [];
  stripe.paymentIntents.create = async params => {
    charges.push(params.amount);
    return {...params, amount_received:params.amount, id:'pi_pipeline', status:'succeeded'};
  };
  let worker, loop;
  const dispatchers = [];
  const simulated = process.env.PAYMENT_PROVIDER === 'simulated';
  const external = simulated;
  try {
    const limiter = gateway('./src/middleware/rateLimiter').rateLimiter({keyPrefix:schema,maxRequests:2});
    const limited = gateway('express')();
    limited.get('/',limiter,(_req,res)=>res.sendStatus(200));
    const burst = await Promise.all(Array.from({length:5},()=>request(limited).get('/')));
    assert.deepEqual(burst.map(res=>res.status).sort(), [200,200,429,429,429]);
    await pool.query('CREATE SCHEMA '+schema);
    await pool.query(fs.readFileSync(path.join(root,'scripts/init.sql'),'utf8'));
    for (const id of [sender,recipient]) {
      await pool.query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'unused')",[id,id+'@example.test']);
      await pool.query('INSERT INTO wallets(user_id,balance) VALUES($1,$2)',[id,id===sender?11000:0]);
    }
    await pool.query(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
      VALUES (gen_random_uuid(),$1,11000,'topup','completed')`,[sender]);
    if (external) {
      for (const lane of ['streams','charges','charges']) {
        dispatchers.push(spawn(process.execPath, ['src/worker.js'], {
          cwd:path.join(root,'gateway'), stdio:'inherit', windowsHide:true,
          env:{...process.env,DISPATCH_LANE:lane},
        }));
      }
    }
    const pump = async () => {
      if (!external) await processBatch();
      for (const d of dispatchers) assert.equal(d.exitCode,null,'Dispatcher exited');
    };
    worker = spawn(process.env.PYTHON || 'python', ['-c', [
      'import asyncio, sys',
      'if sys.platform == "win32": asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())',
      'from src.worker import worker',
      'asyncio.run(worker.start())',
    ].join('\n')], {cwd:path.join(root,'ai-engine'), stdio:'inherit', windowsHide:true});
    loop = consumer.start();
    const ids = [];
    for (const amount of ['10.01','10000.00']) {
      const r = await request(app).post('/api/v1/payments').set('Authorization','Bearer '+token)
        .set('Idempotency-Key',randomUUID()).send({recipientId:recipient,amount});
      assert.equal(r.status,201,r.text);
      ids.push(r.body.payment.id);
    }
    // Include an untrusted copy with an understated amount.
    await redis.xadd(process.env.FRAUD_STREAM_NAME,'*','payment_id',ids[1],'amount','0.01');
    let states;
    for (let i=0;i<130;i++) {
      assert.equal(worker.exitCode,null,'Fraud worker exited');
      await pump();
      states = (await pool.query("SELECT status FROM ledger_entries WHERE type='payment' ORDER BY amount")).rows.map(r=>r.status);
      if (states.join() === 'settled,blocked') break;
      await sleep(150);
    }
    assert.deepEqual(states,['settled','blocked']);
    assert.deepEqual(charges,process.env.PAYMENT_PROVIDER === 'simulated' ? [] : [1001]);
    const balances = await pool.query('SELECT balance FROM wallets WHERE user_id IN ($1,$2) ORDER BY balance',[sender,recipient]);
    assert.deepEqual(balances.rows.map(w=>w.balance),['10.01','10989.99']);
    if (simulated) {
      const auth = gateway('jsonwebtoken').sign({id:recipient},process.env.JWT_SECRET);
      const response = await request(app).post('/api/v1/payments/'+ids[0]+'/refunds')
        .set('Authorization','Bearer '+auth).set('Idempotency-Key',randomUUID()).send({amount:'3.24'});
      assert.equal(response.status,201,response.text);
      for (let i=0;i<60;i++) {
        await pump();
        if ((await pool.query("SELECT 1 FROM ledger_entries WHERE type='refund' AND status='settled'")).rowCount) break;
        await sleep(150);
      }
      const after = await pool.query('SELECT balance FROM wallets ORDER BY balance');
      assert.deepEqual(after.rows.map(w=>w.balance),['6.77','10993.23']);
    }
    assert.deepEqual(await require('../../scripts/reconcile_ledger').reconcile(pool),[]);
  } finally {
    await Promise.all(dispatchers.map(async d => {
      if (d.exitCode !== null || d.signalCode) return;
      const done = once(d,'exit');
      d.kill();
      await done;
    }));
    if (worker) worker.kill();
    await consumer.stop();
    await loop;
    await settlement.close();
    await redis.del(process.env.FRAUD_STREAM_NAME,process.env.LEDGER_STREAM_NAME,process.env.DLQ_STREAM_NAME);
    redis.disconnect();
    await pool.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
    await pool.end();
  }
});
