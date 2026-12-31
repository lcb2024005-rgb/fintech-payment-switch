const {test} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {ingress} = require('../../infra/public/ingress.cjs');
const {check} = require('./public-smoke.cjs');

test('only the sandbox gateway is routed and its operational endpoints stay private', () => {
  const host = 'demo.example.org';
  const {spec} = ingress(host,'traefik','demo-tls');
  assert.deepEqual(spec.tls,[{hosts:[host],secretName:'demo-tls'}]);
  assert.equal(spec.rules.length,1);
  const paths = spec.rules[0].http.paths;
  assert.deepEqual(paths.filter(p=>p.pathType==='Prefix').map(p=>p.path),[
    '/api/v1/auth','/api/v1/wallets','/api/v1/payments',
  ]);
  for (const route of paths) {
    assert.deepEqual(route.backend.service,{name:'gateway',port:{number:3000}});
    assert.doesNotMatch(route.path,/metrics|admin|reviews|webhooks/);
  }
  for (const invalid of ['*.example.org','x','demo.example.org/logs','https://example.org']) {
    assert.throws(()=>ingress(invalid,'traefik','demo-tls'));
  }
  assert.throws(()=>ingress(host,'traefik',''));
});

test('the smoke test rejects credential-bearing origins and remote plaintext HTTP before creating accounts', async () => {
  for (const input of ['http://example.org','https://user:example@example.org','https://example.org/path']) {
    await assert.rejects(check(input),/HTTPS origin/);
  }
});

test('the default simulated cluster keeps internal services private and never mounts a Stripe key', () => {
  const {items} = JSON.parse(execFileSync(process.execPath,['infra/k8s/render.cjs'],{
    env:{...process.env,SWITCH_PUBLIC_HOST:''},
  }));
  assert.deepEqual(items.filter(i=>i.kind==='Service').map(i=>i.metadata.name),['gateway','switch-cache']);
  assert.equal(items.filter(i=>i.kind==='Ingress').length,0);
  for (const item of items.filter(i=>i.kind==='Deployment')) {
    const pod = item.spec.template.spec;
    assert.equal(pod.automountServiceAccountToken,false);
    const env = pod.containers[0].env;
    assert.equal(env.find(e=>e.name==='PAYMENT_PROVIDER').value,'simulated');
    assert.equal(env.some(e=>e.name.startsWith('STRIPE')),false);
    assert.equal(env.some(e=>e.name==='JWT_SECRET'),item.metadata.name==='gateway');
    assert.equal(env.some(e=>e.name==='PUBLIC_SANDBOX'),false);
  }
});

test('a public host enables guest restrictions only on the gateway before exposing it', () => {
  const {items} = JSON.parse(execFileSync(process.execPath,['infra/k8s/render.cjs'],{
    env:{...process.env,SWITCH_PUBLIC_HOST:'demo.example.org'},
  }));
  const flags = items.filter(i=>i.kind==='Deployment').flatMap(i=>
    i.spec.template.spec.containers[0].env.filter(e=>e.name==='PUBLIC_SANDBOX')
      .map(e=>[i.metadata.name,e.value]));
  assert.deepEqual(flags,[['gateway','true']]);
  assert.equal(items.some(i=>i.kind==='Ingress'),false);
});

test('cluster fraud delivery stays sequential unless an explicit bounded width is selected', () => {
  const render = width => {
    const {items} = JSON.parse(execFileSync(process.execPath,['infra/k8s/render.cjs'],{
      env:{...process.env,SWITCH_FRAUD_CONCURRENCY:width},stdio:'pipe',
    }));
    return items.filter(i=>i.kind==='Deployment').flatMap(i=>
      i.spec.template.spec.containers[0].env.filter(e=>e.name==='FRAUD_CONCURRENCY')
        .map(e=>[i.metadata.name,e.value]));
  };
  assert.deepEqual(render(''),[['ai-engine','1']]);
  assert.deepEqual(render('3'),[['ai-engine','3']]);
  for (const width of ['0','7','2.5']) assert.throws(()=>render(width),/SWITCH_FRAUD_CONCURRENCY/);
});
