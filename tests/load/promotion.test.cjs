const { test } = require('node:test');
const assert = require('node:assert/strict');
const { probe, readStats } = require('./promotion.cjs');

const expected = { payment: { id:'original', idempotencyKey:'one-key', senderId:'sender',
  recipientId:'recipient', amount:0.5, currency:'USD', provider:'simulated' } };
const ok = () => Response.json(expected,{status:201});

function trial(replies,after) {
  let clock=0, calls=0, ready=0;
  return probe({
    expected,token:'test-token',
    now:()=>clock,
    pause:async ms=>{assert.ok(ms===500 || ms===1000);clock+=ms;},
    promoted:()=>calls>=after,
    onReady:()=>{ assert.equal(calls,1); ready++; },
    request:async (url,init)=>{
      assert.equal(url,'http://gateway:3000/api/v1/payments');
      assert.equal(init.method,'POST');
      assert.equal(init.headers.Authorization,'Bearer test-token');
      assert.equal(init.headers['Idempotency-Key'],'one-key');
      assert.deepEqual(JSON.parse(init.body),{recipientId:'recipient',amount:'0.50'});
      assert.equal(init.redirect,'manual');
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(ready,calls===0 ? 0 : 1);
      const reply = replies[calls++] ?? ok;
      clock+=reply==='timeout' ? 2000 : 25;
      if (reply==='timeout') throw new DOMException('expired','TimeoutError');
      if (reply==='disconnect') throw new TypeError('fetch failed',{cause:Error('reset')});
      return reply();
    },
  });
}

test('measure gaps between completed replies and restart the recovery streak after a failure',async()=>{
  const result = await trial([ok,()=>new Response('',{status:503}),'timeout','disconnect',ok,ok,
    ()=>new Response('',{status:500}),ok,ok,ok],4);
  assert.deepEqual(result,{attempts:10,matched:6,serverErrors:2,databaseUnavailable:0,timeouts:1,networkErrors:1,
    maxSuccessGapMs:4075,intervalMs:500,requestTimeoutMs:2000,consecutiveAfterPromotion:3});
});

test('count explicit database outages within 5xx responses and honor the retry delay', async()=>{
  const unavailable = delay=>()=>Response.json({code:'DATABASE_UNAVAILABLE'},
    {status:503,headers:{'Retry-After':delay}});
  const result = await trial([ok,unavailable('1'),ok,ok,ok],2);
  assert.equal(result.serverErrors,1);
  assert.equal(result.databaseUnavailable,1);
  assert.equal(result.maxSuccessGapMs,1550);
  assert.deepEqual(readStats('READY\n'+JSON.stringify(result)),result);
  await assert.rejects(trial([ok,unavailable('0')],2),/Retry-After/);
});

test('wait for the promotion signal even if every request succeeds and bound the wait', async()=>{
  const result = await trial([],5);
  assert.equal(result.attempts,8);
  assert.equal(result.matched,8);
  assert.equal(result.maxSuccessGapMs,525);
  await assert.rejects(trial([],Infinity),/deadline/);
});

test('require a healthy baseline and reject changed replies, conflicts and invalid receipts',async()=>{
  await assert.rejects(trial(['timeout'],1),/baseline/);
  for (const status of [200,302,401,409,422,429]) {
    await assert.rejects(trial([ok,()=>new Response('',{status})],1),/Unexpected replay status/);
  }
  for (const change of [{id:'different'},{amount:50},{senderId:'different'}]) {
    const changed = ()=>Response.json({payment:{...expected.payment,...change}},{status:201});
    await assert.rejects(trial([ok,changed],1),{message:'Promotion replay changed the original response'});
  }
  await assert.rejects(trial([ok,()=>new Response('invalid',{status:201})],1),/Invalid replay JSON/);
});

test('only publish complete numeric results and never copy unexpected pod output to the artifact', async()=>{
  const stats = await trial([],1);
  const log = fields=>'READY\n'+JSON.stringify({...stats,...fields})+'\n';
  assert.deepEqual(readStats(log({})),stats);
  for (const fields of [{token:'private'},{matched:3},{consecutiveAfterPromotion:2},
    {networkErrors:-1,timeouts:1},{maxSuccessGapMs:null},{attempts:'4'},{databaseUnavailable:1}]) {
    assert.throws(()=>readStats(log(fields)),/Invalid promotion/);
  }
  for (const output of ['READY\n','READY\nprivate',log({})+'private','private\n'+log({})]) {
    assert.throws(()=>readStats(output),/Invalid promotion/);
  }
});
