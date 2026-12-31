// Exercise only an explicitly selected, simulated deployment with disposable accounts.
const {randomUUID} = require('node:crypto');
const {setTimeout: sleep} = require('node:timers/promises');
const assert = require('node:assert/strict');

async function check(base) {
  const url = new URL(base);
  if (url.origin !== base || (url.protocol!=='https:' && !(url.protocol==='http:' && url.hostname==='127.0.0.1'))) {
    throw Error('Supply an HTTPS origin without credentials or a path, or an explicit loopback address');
  }
  async function call(path, status, token, body, key) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer '+token;
    if (key) headers['Idempotency-Key'] = key;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(base+path,{redirect:'error',method:body?'POST':'GET',
      headers, body:JSON.stringify(body), signal:AbortSignal.timeout(12000)});
    assert.equal(res.status,status,'Unexpected HTTP status '+res.status+' for '+path.split('/').slice(0,4).join('/'));
    return res.json();
  }
  const health = await call('/health',200);
  assert.equal(health.provider,'simulated','This smoke test only supports the simulator');
  assert.equal(health.status,'ok');
  if (url.protocol==='https:') {
    for (const path of ['/metrics','/api/v1/admin/summary','/api/v1/reviews']) {
      const response = await fetch(base+path,{redirect:'manual',signal:AbortSignal.timeout(5000)});
      assert.ok([403,404].includes(response.status),path+' must be private');
    }
  }
  const register = () => call('/api/v1/auth/register',201,null,{
    email:randomUUID()+'@example.test',password:randomUUID(),
  });
  const payer=await register(), recipient=await register();
  const wallet = ({user,token}) => call('/api/v1/wallets/'+user.id,200,token);
  await call('/api/v1/wallets/'+payer.user.id+'/topup',200,payer.token,{amount:'2.00'},randomUUID());
  const key = randomUUID();
  const pay = () => call('/api/v1/payments',201,payer.token,{recipientId:recipient.user.id,amount:'1.25'},key);
  const {payment} = await pay();
  assert.equal((await pay()).payment.id,payment.id);
  for (let i=0;i<90;i++) {
    const {payment:row} = await call('/api/v1/payments/'+payment.id,200,payer.token);
    if (row.status==='settled') {
      assert.equal((await wallet(payer)).wallet.balance,.75);
      assert.equal((await wallet(recipient)).wallet.balance,1.25);
      return;
    }
    assert.ok(!['blocked','failed','cancelled'].includes(row.status));
    await sleep(1000);
  }
  throw Error('Settlement not confirmed within 90 polls');
}
if (require.main === module) {
  check(process.argv[2]).then(()=>console.log('Simulated payment, replay and both balances verified.'))
    .catch(err=>{console.error(err.message);process.exitCode=1;});
}
module.exports = {check};
