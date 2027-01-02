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
  PGOPTIONS:'-c search_path='+schema+',public', LEDGER_BLOCK_MS:'250', DB_POOL_SIZE:'6',
  FRAUD_STREAM_NAME:schema+':fraud', FRAUD_CONSUMER_GROUP:'pipeline-fraud', LEDGER_STREAM_NAME:schema+':ledger',
  FRAUD_CONCURRENCY:'3',
  DLQ_STREAM_NAME:schema+':dlq', AUTO_BLOCK_IP:'false', HOURLY_SEND_LIMIT:'10000', FALLBACK_THRESHOLD:'0.55',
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

// The isolated schema names both streams. Test their backlog before starting real consumers.
async function inspectBacklog() {
  const {snapshot} = gateway('./src/services/operations');
  const metrics = async () => (await request(app).get('/metrics').expect(200)).text;
  const fraud = process.env.FRAUD_STREAM_NAME, ledgerStream = process.env.LEDGER_STREAM_NAME;
  const keys = [fraud,ledgerStream,fraud+':heartbeat',ledgerStream+':heartbeat'];
  assert.ok(keys.every(key=>key.startsWith(schema+':')));
  const empty = {entries:0,oldestSeconds:0};
  assert.deepEqual((await snapshot()).streamBacklog,{fraud:empty,ledger:empty});
  const [seconds] = await redis.time();
  const old = (Number(seconds)-95)*1000+'-0';
  const privateValue = randomUUID();
  try {
    await redis.set(fraud+':heartbeat','1','EX',45);
    await redis.set(ledgerStream+':heartbeat','1','EX',45);
    await redis.xadd(fraud,old,'payment_id',privateValue);
    await redis.xadd(fraud,'*','payment_id',randomUUID());
    await redis.xgroup('CREATE',fraud,'backlog','0');
    await redis.xreadgroup('GROUP','backlog','paused','COUNT',1,'STREAMS',fraud,'>');
    const health = await snapshot();
    assert.deepEqual(health.workers,{fraud:true,ledger:true});
    assert.equal(health.lag,0);
    assert.equal(health.streamBacklog.fraud.entries,2);
    assert.ok(health.streamBacklog.fraud.oldestSeconds>=95);
    assert.deepEqual(health.streamBacklog.ledger,empty);
    assert.match(health.alerts.join(' '),/fraud.*seconds/);
    const waiting = await metrics();
    assert.match(waiting,/payment_stream_entries\{worker="fraud"\} 2\n/);
    assert.match(waiting,/payment_stream_oldest_seconds\{worker="fraud"\} [1-9]\d+\n/);
    assert.match(waiting,/payment_stream_oldest_seconds\{worker="ledger"\} 0\n/);
    for (const value of [privateValue,old,schema]) assert.ok(!waiting.includes(value));
    assert.equal((await redis.xpending(fraud,'backlog'))[0],1);
    assert.equal(await redis.xack(fraud,'backlog',old),1);
    assert.equal(await redis.xdel(fraud,old),1);
    assert.deepEqual((await snapshot()).alerts,[]);
    // A bad stream must not look empty or conceal the other consumer's readings.
    await redis.set(fraud,'wrong-type');
    await redis.xadd(ledgerStream,old,'payment_id',privateValue);
    const partial = await snapshot();
    assert.equal(partial.streamBacklog.fraud,null);
    assert.ok(partial.streamBacklog.ledger.oldestSeconds>=95);
    assert.deepEqual(partial.workers,{fraud:true,ledger:true});
    const unknown = await metrics();
    assert.match(unknown,/payment_stream_oldest_seconds\{worker="fraud"\} Na[nN]\n/);
    assert.match(unknown,/payment_stream_entries\{worker="fraud"\} Na[nN]\n/);
    assert.match(unknown,/payment_stream_entries\{worker="ledger"\} 1\n/);
    assert.match(unknown,/payment_redis_up 0\n/);
    await redis.del(fraud,ledgerStream);
    const drained = await metrics();
    assert.match(drained,/payment_redis_up 1\n/);
    assert.match(drained,/payment_stream_entries\{worker="fraud"\} 0\n/);
    assert.match(drained,/payment_stream_oldest_seconds\{worker="ledger"\} 0\n/);
  } finally {
    await redis.del(...keys);
  }
}

// Stop between publication and processing, with the delivery already pending.
// Delete only this test's stream, including its consumer group and pending list.
async function loseAndRecover(t, stream, group, event, paymentId, expectedState) {
  assert.ok(stream.startsWith(schema + ':'));
  await redis.xgroup('CREATE',stream,group,'0');
  const [[, deliveries]] = await redis.xreadgroup('GROUP',group,'lost','STREAMS',stream,'>');
  assert.deepEqual(deliveries.map(([,fields])=>fields),[['payment_id',paymentId]]);
  assert.equal((await redis.xpending(stream,group))[0],1);
  assert.equal(await redis.del(stream),1);
  assert.equal(await redis.exists(stream),0);

  const job = await pool.query(`
    SELECT e.id, e.attempts, e.status, e.next_attempt_at > now() + interval '4 minutes' AS deferred,
           p.status AS payment_state, s.payment_id AS posting
    FROM outbox_events e JOIN ledger_entries p ON e.payload->>'paymentId'=p.payment_id::text
    LEFT JOIN settlements s ON s.payment_id=p.payment_id
    WHERE p.payment_id=$1 AND e.event_type=$2`, [paymentId,event]);
  assert.equal(job.rowCount,1);
  const { id, ...state } = job.rows[0];
  assert.deepEqual(state,{attempts:1,status:'pending',deferred:true,payment_state:expectedState,posting:null});
  assert.equal(await processBatch('streams'),0,'Publication was retried before the scheduled check');
  assert.equal(await redis.exists(stream),0);

  // Advance only this job's five-minute check. No synthetic XADD or status changes.
  await pool.query('UPDATE outbox_events SET next_attempt_at=now() WHERE id=$1',[id]);
  const claims = await Promise.all([processBatch('streams'),processBatch('streams')]);
  assert.deepEqual(claims.sort(),[0,1]);
  const replay = await redis.xrange(stream,'-','+');
  assert.deepEqual(replay.map(([,fields])=>fields),[['payment_id',paymentId]]);
  const { rows } = await pool.query('SELECT attempts,status FROM outbox_events WHERE id=$1',[id]);
  assert.deepEqual(rows,[{attempts:2,status:'pending'}]);
  t.diagnostic(event + ' stream lost with a pending delivery. Two concurrent publisher calls restored one entry.');
  return id;
}

test('HTTP → fraud worker → provider → ledger, with approved and blocked payments', {timeout:60000}, async t => {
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
  const { name: stream, consumerGroup: group } = ledger('./src/config').ledgerStream;
  try {
    const limiter = gateway('./src/middleware/rateLimiter').rateLimiter({keyPrefix:schema,maxRequests:2});
    const limited = gateway('express')();
    limited.get('/',limiter,(_req,res)=>res.sendStatus(200));
    const burst = await Promise.all(Array.from({length:5},()=>request(limited).get('/')));
    assert.deepEqual(burst.map(res=>res.status).sort(), [200,200,429,429,429]);
    await pool.query('CREATE SCHEMA '+schema);
    await pool.query(fs.readFileSync(path.join(root,'scripts/init.sql'),'utf8'));
    await pool.query(fs.readFileSync(path.join(root,'scripts/migrations/003_operations.sql'),'utf8'));
    await pool.query(fs.readFileSync(path.join(root,'scripts/migrations/004_recovery.sql'),'utf8'));
    await pool.query(fs.readFileSync(path.join(root,'scripts/migrations/005_chargebacks.sql'),'utf8'));
    await t.test('stream backlog covers unread and claimed work without mutating it',inspectBacklog);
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
    const send = async amount => {
      const r = await request(app).post('/api/v1/payments').set('Authorization','Bearer '+token)
        .set('Idempotency-Key',randomUUID()).send({recipientId:recipient,amount});
      assert.equal(r.status,201,r.text);
      return r.body.payment.id;
    };
    const ids = [await send('10.01')];
    const recovered = [];
    if (!external) {
      assert.equal(await processBatch('streams'),1);
      recovered.push(await loseAndRecover(t, process.env.FRAUD_STREAM_NAME,
        process.env.FRAUD_CONSUMER_GROUP,'fraud_check',ids[0],'pending'));
      const held = await request(app).get('/api/v1/wallets/'+sender).set('Authorization','Bearer '+token);
      assert.equal(held.status,200,held.text);
      assert.equal(held.body.wallet.balance,11000);
      assert.equal(held.body.wallet.availableBalance,10989.99);
    }
    ids.push(await send('10000.00'));
    const pump = async () => {
      if (!external) {
        await processBatch();
        if (!loop) {
          if (!await redis.xlen(stream)) return;
          recovered.push(await loseAndRecover(t,stream,group,'settlement',ids[0],'completed'));
          // A crashed replica read the restored settlement and never acknowledged it.
          // Age its pending entry in Redis instead of sleeping for a minute.
          await redis.xgroup('CREATE',stream,group,'0');
          const batch = await redis.xreadgroup('GROUP',group,'stopped','COUNT',1,'STREAMS',stream,'>');
          const [[messageId,fields]] = batch[0][1];
          assert.deepEqual(fields,['payment_id',ids[0]]);
          assert.deepEqual(await redis.xclaim(stream,group,'stopped',0,messageId,'IDLE',65000,'JUSTID'),[messageId]);
          assert.equal((await redis.xpending(stream,group))[0],1);
          loop = consumer.start();
        }
      }
      for (const d of dispatchers) assert.equal(d.exitCode,null,'Dispatcher exited');
    };
    worker = spawn(process.env.PYTHON || 'python', ['-c', [
      'import asyncio, sys',
      'if sys.platform == "win32": asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())',
      'from src.worker import worker',
      'asyncio.run(worker.start())',
    ].join('\n')], {cwd:path.join(root,'ai-engine'), stdio:'inherit', windowsHide:true});
    if (external) loop = consumer.start();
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
    if (!external) {
      // A later verification pass must retire both jobs once the payment has settled.
      assert.equal(recovered.length,2);
      await pool.query('UPDATE outbox_events SET next_attempt_at=now() WHERE id=ANY($1)',[recovered]);
      assert.equal(await processBatch('streams'),2);
      const retired = await pool.query(`SELECT id FROM outbox_events WHERE id=ANY($1)
        AND status='processed' AND attempts=3 AND processed_at IS NOT NULL`,[recovered]);
      assert.equal(retired.rowCount,2);
      // Lose the group, then publish a duplicate before it can be rebuilt.
      // The same running consumer must replay it from zero and drain its PEL.
      const drain = async () => {
        for (let i=0;i<80 && await redis.xlen(stream);i++) await sleep(100);
        assert.equal(await redis.xlen(stream),0,'Settlement stream did not drain');
        assert.equal((await redis.xpending(stream,group))[0],0);
      };
      await drain();
      const [[destroyError,destroyed],[addError,copy]] = await redis.multi()
        .xgroup('DESTROY',stream,group).xadd(stream,'*','payment_id',ids[0]).exec();
      assert.ifError(destroyError);
      assert.equal(destroyed,1);
      assert.ifError(addError);
      assert.ok(copy);
      await drain();
      assert.equal(await consumer.redisHealthCheck(),true);
      const posted = await pool.query('SELECT count(*) FROM settlements WHERE payment_id=$1',[ids[0]]);
      assert.equal(posted.rows[0].count,'1');
    }
    // Exercise a real compensating entry through the same dispatcher and consumer.
    stripe.refunds.create = async params => ({
      ...params, id:'re_pipeline', currency:'usd', status:'succeeded', livemode:false
    });
    const refund = await request(app).post('/api/v1/payments/'+ids[0]+'/refunds')
      .set('Authorization','Bearer '+gateway('jsonwebtoken').sign({id:recipient},process.env.JWT_SECRET))
      .set('Idempotency-Key',randomUUID()).send({amount:'10.01',reason:'Full return'});
    assert.equal(refund.status,202,refund.text);
    for (let i=0;i<60;i++) {
      await pump();
      const state = await pool.query('SELECT status FROM ledger_entries WHERE payment_id=$1',[refund.body.refund.id]);
      if (state.rows[0].status==='settled') break;
      await sleep(100);
    }
    const returned = await pool.query('SELECT balance FROM wallets WHERE user_id IN ($1,$2) ORDER BY balance',[sender,recipient]);
    assert.deepEqual(returned.rows.map(w=>w.balance),['0.00','11000.00']);
    // Each part passes scoring alone. Together with the first $10.01 they exceed the
    // hourly limit, so only one can be approved, in whichever order they are decided.
    stripe.paymentIntents.create = async params =>
      ({...params, amount_received:params.amount, id:'pi_'+params.metadata.internal_payment_id, status:'succeeded'});
    const parts = await Promise.all([send('5100.10'),send('5100.20')]);
    const settled = async (list, expected) => {
      let rows;
      for (let i=0;i<100;i++) {
        await pump();
        ({rows} = await pool.query('SELECT payment_id,status,metadata FROM ledger_entries WHERE payment_id=ANY($1)',[list]));
        if (rows.map(r=>r.status).sort().join() === expected) return rows;
        await sleep(100);
      }
      assert.fail('Unexpected states: '+rows.map(r=>r.status));
    };
    const outcome = await settled(parts,'blocked,settled');
    const stopped = outcome.find(r=>r.status==='blocked');
    assert.equal(stopped.metadata.blockReason,'hourly_limit');
    const view = await request(app).get('/api/v1/payments/'+stopped.payment_id).set('Authorization','Bearer '+token);
    assert.equal(view.body.payment.blockReason,'hourly_limit');
    // A blocked part does not use up the allowance.
    await settled([await send('20.00')],'settled');
    const scored = await pool.query("SELECT metadata->>'blockReason' AS reason FROM ledger_entries WHERE payment_id=$1",[ids[1]]);
    assert.equal(scored.rows[0].reason,'fraud_score');
    // The fraud worker also emits a heartbeat when idle (5s blocking read).
    for (let i=0;i<60 && !await redis.get(process.env.FRAUD_STREAM_NAME+':heartbeat');i++) await sleep(100);
    const health = await gateway('./src/services/operations').snapshot();
    assert.deepEqual(health.workers,{fraud:true,ledger:true});
    const { reconcile } = require('../../scripts/reconcile_ledger');
    assert.deepEqual(await reconcile(pool),[]);
    if (simulated) {
      await t.test('public sandbox routes register two wallets and settle a replayed payment', async () => {
        const { check } = require('./public-smoke.cjs');
        const server = app.listen(0, '127.0.0.1');
        try {
          await once(server,'listening');
          await check('http://127.0.0.1:'+server.address().port);
          assert.deepEqual(await reconcile(pool),[]);
        } finally {
          server.close();
        }
      });
      await t.test('shared and independent wallets settle every funded request under contention', async t => {
        const { measureContention } = require('../load/wallet_contention.cjs');
        const sign = id => gateway('jsonwebtoken').sign({id},process.env.JWT_SECRET);
        const results = await measureContention({app,pool,request,sign});
        await pump();
        assert.equal(worker.exitCode,null,'Fraud worker exited');
        assert.deepEqual(await reconcile(pool),[]);
        for (const result of results) t.diagnostic('wallet load '+JSON.stringify(result));
      });
      if (process.env.TEST_TRACE_PORT) {
        await t.test('every posted payment has a connected six-span trace', async t => {
          const { rows } = await pool.query(`SELECT e.payload->>'traceparent' AS parent
            FROM ledger_entries p
            LEFT JOIN outbox_events e ON e.event_type='fraud_check' AND e.payload->>'paymentId'=p.payment_id::text
            WHERE p.type='payment' AND p.status='settled'`);
          const expected = new Set(rows.map(row => row.parent?.split('-')[1]));
          assert.ok(rows.length > 100 && !expected.has(undefined));
          assert.equal(expected.size,rows.length);
          // Wait for batched exports before terminating the subprocesses.
          const port = Number(process.env.TEST_TRACE_PORT);
          let missing;
          for (let i=0;i<50;i++) {
            const response = await fetch('http://127.0.0.1:'+port+'/verified',{signal:AbortSignal.timeout(2000)});
            const complete = new Set(await response.json());
            missing = [...expected].filter(id=>!complete.has(id)).length;
            if (!missing) break;
            await sleep(200);
          }
          assert.equal(missing,0,'Some settled payments have incomplete traces');
          t.diagnostic('Verified all '+expected.size+' settled payment traces');
        });
      }
    }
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
    await gateway('./src/services/tracing').shutdown();
    await ledger('./src/tracing').shutdown();
    await redis.del(process.env.FRAUD_STREAM_NAME,process.env.LEDGER_STREAM_NAME,process.env.DLQ_STREAM_NAME,
      process.env.FRAUD_STREAM_NAME+':heartbeat',process.env.LEDGER_STREAM_NAME+':heartbeat');
    redis.disconnect();
    await pool.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
    await pool.end();
  }
});
