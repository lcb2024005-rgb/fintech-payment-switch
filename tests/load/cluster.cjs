// Run only inside the throwaway k3d drill, via kubectl exec -i ... -- node - .
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const { reconcile } = require('./src/services/reconcile');
const pool = new Pool({connectionString:process.env.DATABASE_URL, max:2});
const gateway = 'http://gateway:3000';
const [operation, connections, rounds] = process.argv.slice(2);
const clients = Number(connections), perClient = Number(rounds);
const total = clients * perClient;

function stats(data) {
  const values = [...data].sort((a,b)=>a-b);
  const percentile = p => +values[Math.ceil(values.length*p)-1].toFixed(2);
  return {p50:percentile(.5),p95:percentile(.95),p99:percentile(.99),max:percentile(1)};
}

async function receipts() {
  const { rows } = await pool.query(`SELECT payment_id, sender_id, recipient_id, amount, currency
    FROM settlements ORDER BY payment_id`);
  assert.equal(rows.length,total);
  const issues = await reconcile(pool);
  assert.equal(issues.length,0,issues.map(x=>x.issue).join(', '));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

async function run() {
  assert.equal(process.env.PAYMENT_PROVIDER,'simulated');
  assert.equal(process.env.SWITCH_DISPOSABLE_DRILL,'yes');
  assert.ok(Number.isInteger(clients) && clients>0 && clients<=64);
  assert.ok(Number.isInteger(perClient) && perClient>0 && perClient<=256);
  if (operation==='verify') return console.log(await receipts());
  assert.equal(operation,'load');
  const health = await (await fetch(gateway+'/health')).json();
  assert.equal(health.provider,'simulated');
  assert.equal(health.status,'ok');
  const senders = Array.from({length:clients},()=>randomUUID());
  const recipients = senders.map(()=>randomUUID());
  const users = [...senders,...recipients];
  const funding = perClient / 2;
  assert.equal((await pool.query('SELECT 1 FROM ledger_entries LIMIT 1')).rowCount,0,'Requires empty fixture');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`INSERT INTO users(id,email,password_hash)
      SELECT id,id::text||'@example.test','unused' FROM unnest($1::uuid[]) id`,[users]);
    await db.query(`INSERT INTO wallets(user_id,balance)
      SELECT id, CASE WHEN id=ANY($2::uuid[]) THEN $3::numeric ELSE 0 END
      FROM unnest($1::uuid[]) id`,[users,senders,funding]);
    await db.query(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
      SELECT gen_random_uuid(),id,$2,'topup','completed' FROM unnest($1::uuid[]) id`,[senders,funding]);
    await db.query('COMMIT');
  } finally {
    db.release(true);
  }
  const accepted = new Map(), http = [];
  let replay;
  const start = performance.now();
  const results = await Promise.allSettled(senders.map(async (sender,i)=>{
    const token = jwt.sign({id:sender},process.env.JWT_SECRET,{expiresIn:'15m'});
    const recipientId = recipients[i];
    for (let j=0; j<perClient; j++) {
      const key = randomUUID();
      const post = async () => {
        const res = await fetch(gateway+'/api/v1/payments',{method:'POST',
          headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','Idempotency-Key':key},
          body:JSON.stringify({recipientId,amount:'0.50'}),signal:AbortSignal.timeout(30000)});
        assert.equal(res.status,201,'Unexpected payment status '+res.status);
        return res.json();
      };
      const before = performance.now();
      const response = await post();
      http.push(performance.now()-before);
      const {id} = response.payment;
      assert.ok(id && !accepted.has(id));
      accepted.set(id,{sender,recipientId});
      if (i===0 && j===0) {
        const p = response.payment;
        assert.ok(p.senderId===sender && p.recipientId===recipientId && p.idempotencyKey===key &&
          p.provider==='simulated' && p.amount===0.5 && p.currency==='USD','Invalid replay fixture');
        replay = response;
      }
      if (j===0) assert.equal((await post()).payment.id,id,'Retry changed the payment ID');
    }
  }));
  for (const result of results) if (result.status==='rejected') throw result.reason;
  const acceptSeconds = (performance.now()-start)/1000;
  assert.equal(accepted.size,total);
  const deadline = performance.now()+300000;
  for (;;) {
    const states = (await pool.query("SELECT status,count(*)::int AS n FROM ledger_entries WHERE type='payment' GROUP BY status")).rows;
    if (states.length===1 && states[0].status==='settled' && states[0].n===total) break;
    assert.ok(performance.now()<deadline,'Drain timeout '+JSON.stringify(states));
    await sleep(500);
  }
  const drainSeconds = (performance.now()-start)/1000;
  // Use one database clock. Each stage includes the wait for its outbox and workers.
  const { rows } = await pool.query(`SELECT s.*,
    1000*extract(epoch FROM (approved.recorded_at-started.recorded_at))::float8 AS fraud,
    1000*extract(epoch FROM (charged.recorded_at-approved.recorded_at))::float8 AS provider,
    1000*extract(epoch FROM (posted.recorded_at-charged.recorded_at))::float8 AS ledger,
    1000*extract(epoch FROM (posted.recorded_at-started.recorded_at))::float8 AS ms
    FROM settlements s
    JOIN payment_events started ON s.payment_id=started.payment_id AND started.status='pending'
    JOIN payment_events approved ON s.payment_id=approved.payment_id AND approved.status='approved'
    JOIN payment_events charged ON s.payment_id=charged.payment_id AND charged.status='completed'
    JOIN payment_events posted ON s.payment_id=posted.payment_id AND posted.status='settled'`);
  assert.equal(rows.length,total);
  for (const row of rows) {
    assert.deepEqual(accepted.get(row.payment_id),{sender:row.sender_id,recipientId:row.recipient_id});
    assert.equal(row.amount,'0.50');
    assert.equal(row.currency,'USD');
    accepted.delete(row.payment_id);
  }
  assert.equal(accepted.size,0);
  assert.equal((await pool.query(`SELECT 1 FROM wallets
    WHERE balance<>CASE WHEN user_id=ANY($1::uuid[]) THEN 0 ELSE $2::numeric END`,[senders,funding])).rowCount,0);
  const digest = await receipts();
  // Only this pod sees the original response. The probe removes it before replay.
  fs.writeFileSync('/tmp/drill-accepted.json',JSON.stringify(replay),{flag:'wx',mode:0o600});
  const stagesMs = Object.fromEntries(['fraud','provider','ledger'].map(stage=>
    [stage,stats(rows.map(row=>row[stage]))]));
  console.log(JSON.stringify({clients,perClient,settled:total,retries:clients,issues:0,stagesMs,
    acceptanceMs:stats(http),settlementMs:stats(rows.map(r=>r.ms)),
    acceptanceSeconds:+acceptSeconds.toFixed(3),throughSettlementSeconds:+drainSeconds.toFixed(3),
    acceptedPerSecond:+(total/acceptSeconds).toFixed(2),digest}));
}
run().catch(e=>{ console.error(e.message); process.exitCode=1; }).finally(()=>pool.end());
