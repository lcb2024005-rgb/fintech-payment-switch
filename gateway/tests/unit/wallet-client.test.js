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
