// Runs inside the simulated pipeline's private schema with its existing workers.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');

const clients = 6;
const perClient = 4;
const amount = '0.50';

function distribution(samples) {
  const sorted = [...samples].sort((a,b) => a-b);
  const percentile = p => Number(sorted[Math.ceil(sorted.length*p)-1].toFixed(2));
  return {p50:percentile(0.50),p95:percentile(0.95)};
}

async function seed(pool, shared) {
  const payers = Array.from({length:shared ? 1 : clients}, () => randomUUID());
  const recipients = Array.from({length:clients}, () => randomUUID());
  const users = [...payers,...recipients];
  const funding = clients * perClient * Number(amount) / payers.length;
  await pool.query(`INSERT INTO users(id,email,password_hash)
    SELECT id,id::text||'@example.test','unused' FROM unnest($1::uuid[]) id`,[users]);
  await pool.query(`INSERT INTO wallets(user_id,balance)
    SELECT id,CASE WHEN id=ANY($2::uuid[]) THEN $3::numeric ELSE 0 END
    FROM unnest($1::uuid[]) id`,[users,payers,funding]);
  await pool.query(`INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
    SELECT gen_random_uuid(),id,$2,'topup','completed' FROM unnest($1::uuid[]) id`,[payers,funding]);
  return {payers,recipients,users};
}

async function postings(pool, ids) {
  const deadline = performance.now()+15000;
  // The poll only determines completion. Both timestamps come from the database.
  while (true) {
    const { rows } = await pool.query(`SELECT s.payment_id,s.sender_id,s.recipient_id,s.amount,
      extract(epoch FROM (done.recorded_at-started.recorded_at))::float8*1000 AS elapsed
      FROM settlements s
      JOIN payment_events started ON started.payment_id=s.payment_id AND started.status='pending'
      JOIN payment_events done ON done.payment_id=s.payment_id AND done.status='settled'
      WHERE s.payment_id=ANY($1::uuid[])`,[ids]);
    if (rows.length === ids.length) return rows;
    if (performance.now() >= deadline) assert.fail(`Only ${rows.length}/${ids.length} payments settled`);
    await sleep(100);
  }
}

async function wave(pool, server, request, sign, shared) {
  const {payers,recipients,users} = await seed(pool,shared);
  const lanes = recipients.map((recipientId,i) => {
    const senderId = payers[i % payers.length];
    const auth = 'Bearer '+sign(senderId);
    const post = () => request(server).post('/api/v1/payments').set('Authorization',auth)
      .set('Idempotency-Key',randomUUID()).send({recipientId,amount}).timeout(8000);
    return {senderId,recipientId,post};
  });
  const accepted = new Map();
  // Let all clients finish before closing the listener, including on a failed assertion.
  const outcomes = await Promise.allSettled(lanes.map(async ({senderId,recipientId,post}) => {
    for (let i=0; i<perClient; i++) {
      const pending = post();
      const start = performance.now();
      const response = await pending;
      const elapsed = performance.now()-start;
      assert.equal(response.status,201,response.text);
      accepted.set(response.body.payment.id,{senderId,recipientId,elapsed});
    }
  }));
  const failed = outcomes.find(outcome=>outcome.status==='rejected');
  if (failed) throw failed.reason;
  assert.equal(accepted.size, clients*perClient);
  // The whole budget is reserved or posted. No client can spend an extra 50 cents.
  const rejected = await Promise.all(lanes.map(lane => lane.post()));
  for (const response of rejected) {
    assert.equal(response.status,422,response.text);
    assert.equal(response.body.error,'Insufficient Funds');
  }

  const rows = await postings(pool,[...accepted.keys()]);
  assert.equal(new Set(rows.map(r=>r.payment_id)).size,accepted.size);
  for (const row of rows) {
    const expected = accepted.get(row.payment_id);
    assert.equal(row.sender_id,expected.senderId);
    assert.equal(row.recipient_id,expected.recipientId);
    assert.equal(row.amount,amount);
    assert.ok(Number.isFinite(row.elapsed) && row.elapsed>=0);
  }
  const wallets = await pool.query('SELECT user_id,balance FROM wallets WHERE user_id=ANY($1::uuid[])',[users]);
  assert.equal(wallets.rowCount,users.length);
  for (const wallet of wallets.rows) {
    const credit = (perClient * Number(amount)).toFixed(2);
    assert.equal(wallet.balance,payers.includes(wallet.user_id) ? '0.00' : credit);
  }
  return {accept:[...accepted.values()].map(r=>r.elapsed),settle:rows.map(r=>r.elapsed),rejected:rejected.length};
}

async function measureContention({app,pool,request,sign}) {
  assert.equal(process.env.PAYMENT_PROVIDER,'simulated');
  const results = {warmup:[],shared:[],independent:[]};
  const first = process.env.TEST_WALLET_FIRST || 'shared';
  assert.ok(['shared','independent'].includes(first),'TEST_WALLET_FIRST must be shared or independent');
  const second = first==='shared' ? 'independent' : 'shared';
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    // Report the first six-client burst separately. It includes startup costs
    // that otherwise skewed the p95 of whichever scenario went first.
    results.warmup.push(await wave(pool,server,request,sign,false));
    // Reverse the order on the second pass and use fresh wallets for each wave.
    for (const scenario of [first,second,second,first]) {
      results[scenario].push(await wave(pool,server,request,sign,scenario==='shared'));
    }
  } finally {
    await new Promise(resolve=>server.close(resolve));
  }
  return Object.entries(results).map(([scenario,waves]) => {
    const accepted = waves.flatMap(w=>w.accept);
    const settled = waves.flatMap(w=>w.settle);
    return {scenario,first,clients,accepted:accepted.length,settled:settled.length,
      rejected:waves.reduce((n,w)=>n+w.rejected,0),
      httpAcceptanceMs:distribution(accepted),pendingToSettledMs:distribution(settled)};
  });
}

module.exports = { measureContention };
