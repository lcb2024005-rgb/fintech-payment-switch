const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { webcrypto } = require('node:crypto');
const vm = require('node:vm');

// Run the exact no-build scripts used by the browser, with no network or DOM.
function load(name, symbol, globals = {}) {
  const source = readFileSync(join(__dirname, '../../public', name), 'utf8');
  return vm.runInNewContext(source + '\n' + symbol, {
    crypto: webcrypto, URLSearchParams, AbortSignal, structuredClone, ...globals
  });
}

const response = (status, body) => ({ ok: status < 400, status, json: async () => body });

test('parallel 401s rotate once and preserve the original payment and key', async () => {
  const requests = [];
  const fetch = jest.fn(async (url, options) => {
    if (url.endsWith('/refresh')) {
      expect(JSON.parse(options.body)).toEqual({ refreshToken: 'single-use' });
      return response(200, { token: 'new', refreshToken: 'rotated' });
    }
    if (options.method === 'POST') requests.push(options);
    return options.headers.Authorization === 'Bearer new' ? response(201, {}) : response(401, {});
  });
  const Gateway = load('client.js', 'Gateway', { fetch });
  const api = new Gateway({ token: 'old', refreshToken: 'single-use' });
  const body = { recipientId: webcrypto.randomUUID(), amount: '123.45', currency: 'USD' };
  await Promise.all([api.submit({ body, key: 'retry' }), api.api('/payments')]);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/refresh'))).toHaveLength(1);
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.headers['Idempotency-Key']).toBe('retry');
    expect(JSON.parse(request.body)).toEqual(body);
  }
});

const outage = () => ({...response(503,{code:'DATABASE_UNAVAILABLE'}),
  headers:{get:name=>name.toLowerCase()==='retry-after' ? '1' : null}});

test('a keyed write backs off across a database outage, preserving the request even through token rotation', async()=>{
  const delays = [];
  const body = {recipientId:webcrypto.randomUUID(),amount:'2.34'};
  const original = JSON.stringify(body);
  const fetch = jest.fn()
    .mockResolvedValueOnce(outage())
    .mockResolvedValueOnce(response(401,{}))
    .mockResolvedValueOnce(response(200,{token:'new',refreshToken:'rotated'}))
    .mockResolvedValueOnce(outage())
    .mockResolvedValueOnce(response(201,{payment:{id:'original'}}));
  const Gateway = load('client.js','Gateway',{fetch,setTimeout:(resume,ms)=>{delays.push(ms);resume();}});
  const api = new Gateway({token:'old',refreshToken:'one'});
  const pending = api.submit({body,key:'unique'});
  body.amount = '5.00';
  expect((await pending).payment.id).toBe('original');
  expect(delays).toHaveLength(2);
  delays.forEach((ms,i)=>{
    expect(ms).toBeGreaterThanOrEqual((i+1)*1000);
    expect(ms).toBeLessThan((i+1)*1000+250);
  });
  const writes = fetch.mock.calls.filter(([path])=>path.endsWith('/payments')).map(([,init])=>init);
  expect(writes.map(init=>init.headers.Authorization)).toEqual(['Bearer old','Bearer old','Bearer new','Bearer new']);
  for (const init of writes) {
    expect(init.body).toBe(original);
    expect(init.headers['Idempotency-Key']).toBe('unique');
  }
});

test('stop after two outage retries and never replay an unkeyed write, conflict or generic failure', async()=>{
  const fetch = jest.fn().mockImplementation(async()=>outage());
  const Gateway = load('client.js','Gateway',{fetch,setTimeout:resume=>resume()});
  const api = new Gateway({token:'session'});
  const body={recipientId:webcrypto.randomUUID(),amount:'2.34'};
  await expect(api.submit({body,key:'once'})).rejects.toMatchObject({status:503});
  expect(fetch).toHaveBeenCalledTimes(3);
  fetch.mockClear();
  await expect(api.submit({body})).rejects.toMatchObject({status:503});
  expect(fetch).toHaveBeenCalledTimes(1);
  for (const result of [response(409,{}),response(500,{}),response(503,{}),
    {...outage(),headers:{get:()=>null}},{...outage(),headers:{get:()=>'45'}}]) {
    fetch.mockClear().mockResolvedValue(result);
    await expect(api.submit({body,key:'once'})).rejects.toMatchObject({status:result.status});
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});

test('demo reserves exactly once, releases on settlement and never contacts the API', async () => {
  let settle;
  const Demo = load('demo.js', 'Demo', { setTimeout: fn => { settle = fn; } });
  const demo = new Demo();
  const before = await demo.overview();
  const request = { key: 'retry', body: { amount: '0.51', recipientId: webcrypto.randomUUID() } };
  const { payment } = await demo.submit(request);
  expect((await demo.submit(request)).payment.id).toBe(payment.id);
  const reserved = await demo.overview();
  expect(reserved.wallet.balance).toBe(before.wallet.balance);
  expect(reserved.wallet.availableBalance).toBeCloseTo(before.wallet.availableBalance - 0.51);
  expect(reserved.days).toEqual(before.days);
  settle();
  const posted = await demo.overview();
  expect(posted.wallet.availableBalance).toBe(reserved.wallet.availableBalance);
  expect(posted.wallet.balance).toBeCloseTo(before.wallet.balance - 0.51);
  expect(reserved.payments[0].status).toBe('pending');
  expect(posted.payments[0].status).toBe('settled');
});
