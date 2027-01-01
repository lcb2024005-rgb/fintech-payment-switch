// A single client retries one already-settled request through the gateway Service.
const { isDeepStrictEqual } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const fs = require('node:fs');
const initial = {attempts:0,matched:0,serverErrors:0,databaseUnavailable:0,timeouts:0,networkErrors:0,
  maxSuccessGapMs:0,intervalMs:500,requestTimeoutMs:2000,consecutiveAfterPromotion:0};

// The runner only accepts the two expected lines and numeric aggregates from the pod.
function readStats(output) {
  const lines = output.trim().split(/\r?\n/);
  const invalid = Error('Invalid promotion results');
  if (lines.length!==2 || lines[0]!=='READY') throw invalid;
  let stats;
  try { stats=JSON.parse(lines[1]); } catch { throw invalid; }
  if (!stats || !isDeepStrictEqual(Object.keys(stats).sort(),Object.keys(initial).sort())) throw invalid;
  for (const [key,value] of Object.entries(stats)) {
    if (!Number.isFinite(value) || value<0 || (key!=='maxSuccessGapMs' && !Number.isSafeInteger(value))) throw invalid;
  }
  if (stats.attempts!==stats.matched+stats.serverErrors+stats.timeouts+stats.networkErrors ||
      stats.databaseUnavailable>stats.serverErrors || stats.consecutiveAfterPromotion!==3 || stats.matched<4) throw invalid;
  return stats;
}

async function attempt(request, options, expected, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let response, text;
  try {
    response = await request('http://gateway:3000/api/v1/payments',{...options,signal});
    text = await response.text();
  } catch (error) {
    if (signal.aborted || error.name==='TimeoutError') return 'timeouts';
    if (error instanceof TypeError && error.cause) return 'networkErrors';
    throw error;
  }
  if (response.status===503) {
    let body;
    try { body=JSON.parse(text); } catch { return 'serverErrors'; }
    if (body?.code==='DATABASE_UNAVAILABLE') {
      if (response.headers.get('Retry-After')!=='1') throw Error('Unexpected database Retry-After');
      return 'databaseUnavailable';
    }
  }
  if (response.status>=500) return 'serverErrors';
  if (response.status!==201) throw Error('Unexpected replay status '+response.status);
  let actual;
  try { actual=JSON.parse(text); } catch { throw Error('Invalid replay JSON'); }
  // Never print either body, even for a mismatch.
  if (!isDeepStrictEqual(actual,expected)) throw Error('Promotion replay changed the original response');
  return 'matched';
}

async function probe({expected,token,promoted,onReady,request=fetch,now=()=>performance.now(),pause=sleep}) {
  const {recipientId,idempotencyKey} = expected.payment;
  const options = {
    method:'POST',redirect:'manual',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','Idempotency-Key':idempotencyKey},
    body:JSON.stringify({recipientId,amount:'0.50'}),
  };
  const stats = {...initial};
  const deadline = now()+300000;
  let previous;
  while (now()<deadline) {
    // A request that began before the signal cannot count towards recovery.
    const after = promoted();
    const outcome = await attempt(request,options,expected,stats.requestTimeoutMs);
    const finished = now();
    stats.attempts++;
    stats[outcome]++;
    if (outcome==='databaseUnavailable') stats.serverErrors++;
    if (stats.attempts===1) {
      if (outcome!=='matched' || after) throw Error('Unhealthy replay baseline');
      onReady();
    }
    if (outcome==='matched') {
      if (previous!==undefined) stats.maxSuccessGapMs=Math.max(stats.maxSuccessGapMs,finished-previous);
      previous=finished;
      if (after) stats.consecutiveAfterPromotion++;
    } else {
      stats.consecutiveAfterPromotion=0;
    }
    if (stats.consecutiveAfterPromotion===3 && finished<deadline) {
      stats.maxSuccessGapMs = +stats.maxSuccessGapMs.toFixed(2);
      return stats;
    }
    await pause(outcome==='databaseUnavailable' ? 1000 : stats.intervalMs);
  }
  throw Error('Promotion replay exceeded deadline');
}

async function run() {
  if (process.env.SWITCH_DISPOSABLE_DRILL!=='yes' || process.env.PAYMENT_PROVIDER!=='simulated') {
    throw Error('Promotion replay requires a disposable simulated cluster');
  }
  const path = '/tmp/drill-accepted.json';
  let expected;
  try { expected=JSON.parse(fs.readFileSync(path,'utf8')); }
  catch { throw Error('Missing or invalid replay fixture'); }
  fs.unlinkSync(path);
  const token = require('jsonwebtoken').sign({id:expected.payment.senderId},process.env.JWT_SECRET,{expiresIn:'6m'});
  const stats = await probe({expected,token,onReady:()=>console.log('READY'),
    promoted:()=>fs.existsSync('/tmp/drill-primary-changed')});
  console.log(JSON.stringify(stats));
}

// kubectl exec -i feeds this file to node on stdin.
if (process.argv[1]==='-' && process.argv[2]==='promotion') {
  run().catch(error=>{console.error(error.message);process.exitCode=1;});
}
module.exports = {probe,readStats};
