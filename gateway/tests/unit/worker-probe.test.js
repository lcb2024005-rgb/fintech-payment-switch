const request = require('supertest');
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/config', () => ({ fraudStream: { name: 'test' } }));
jest.mock('../../src/services/charge', () => ({ charge: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ error: jest.fn(), warn: jest.fn() }));

const { query } = require('../../src/config/database');
const { charge } = require('../../src/services/charge');
const dispatcher = require('../../src/services/outboxDispatcher');
const probe = require('../../src/services/workerProbe');

async function check(server, ready) {
  await request(server).head('/health').expect(ready ? 200 : 503);
  const { text } = await request(server).get('/metrics').expect(200)
    .expect('Content-Type', /^text\/plain; version=0\.0\.4/);
  expect(text.split('\n').filter(line => line && !line.startsWith('#')))
    .toEqual(['payment_dispatcher_ready '+Number(ready)]);
}

test('a stalled charge loses readiness before its lease expires and recovers on the next poll', async () => {
  jest.useFakeTimers({doNotFake:['nextTick','setImmediate','setTimeout','clearTimeout']});
  const reply = Promise.withResolvers();
  const server = probe(dispatcher, null);
  charge.mockReturnValueOnce(reply.promise);
  query.mockResolvedValue({rows:[]}).mockResolvedValueOnce({rows:[
    { id:'job', event_type:'charge', payload:{paymentId:'test-payment'}, attempts:1 },
  ]});
  dispatcher.start('charges');
  try {
    await check(server, false);
    await jest.advanceTimersByTimeAsync(500);
    expect(charge).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(119999);
    await check(server, true);
    await jest.advanceTimersByTimeAsync(1);
    await check(server, false);
    expect(query).toHaveBeenCalledTimes(1);
    reply.resolve();
    await jest.advanceTimersByTimeAsync(500);
    await check(server, true);
    expect(charge).toHaveBeenCalledTimes(1);
  } finally {
    reply.resolve();
    await dispatcher.stop();
    jest.useRealTimers();
  }
});

test('publisher probes report Redis loss and recovery without exposing other routes', async () => {
  const redis = { status:'ready' };
  const server = probe({healthy:()=>true},redis);
  await check(server,true);
  redis.status = 'reconnecting';
  await check(server,false);
  redis.status = 'ready';
  await check(server,true);
  await request(server).get('/').expect(404);
});
