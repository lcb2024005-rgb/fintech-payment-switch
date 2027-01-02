const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const Redis = require('ioredis');
const settlement = require('../src/settlement');
const { handleBatch, handleDelivery } = require('../src/delivery');

const options = { skip: !process.env.TEST_REDIS_URL && 'requires disposable Redis 7', timeout: 10000 };

async function pending(t, paymentId) {
  const redis = new Redis(process.env.TEST_REDIS_URL, {
    enableReadyCheck: process.env.TEST_REDIS_EMULATOR !== '1',
    maxRetriesPerRequest: 1,
  });
  const name = 'test:ledger:' + randomUUID();
  const dlq = name + ':dlq';
  const group = 'test-settlement';
  const worker = { name, consumerGroup: group, consumerName: 'first' };
  const replacement = { ...worker, consumerName: 'replacement' };
  t.after(async () => {
    try { await redis.del(name, dlq); } finally { redis.disconnect(); }
  });
  await redis.xgroup('CREATE', name, group, '0', 'MKSTREAM');
  const id = await redis.xadd(name, '*', 'payment_id', paymentId, 'note', 'private-data');
  const [[, [delivery]]] = await redis.xreadgroup('GROUP', group, worker.consumerName, 'STREAMS', name, '>');
  assert.equal(delivery[0], id);
  const claim = () => redis.xclaim(name, group, replacement.consumerName, 0, id);
  const owner = async () => (await redis.xpending(name, group, id, id, 1))[0]?.[1];
  return { redis, name, dlq, worker, replacement, delivery, id, claim, owner };
}

test('a delayed commit cannot acknowledge a delivery claimed by another consumer', options, async t => {
  const paymentId = randomUUID();
  const { redis, name, dlq, worker, replacement, delivery, claim, owner } = await pending(t, paymentId);
  // Simulate a slow transaction whose Redis delivery moves while PostgreSQL commits.
  // A replay returns success for the same payment once it is settled.
  const post = t.mock.method(settlement, 'settle', async () => true);
  post.mock.mockImplementationOnce(async () => {
    await claim();
    return true;
  });
  await handleDelivery(redis, worker, delivery);
  assert.equal(await owner(), replacement.consumerName);
  assert.equal(await redis.xlen(name), 1);
  await handleDelivery(redis, replacement, delivery);
  assert.equal(await owner(), undefined);
  assert.equal(await redis.xlen(name), 0);
  assert.equal(await redis.xlen(dlq), 0);
});

test('a response from the old group cannot erase an unread entry after group recreation', options, async t => {
  const { redis, name, worker, replacement, delivery, id } = await pending(t, randomUUID());
  const group = worker.consumerGroup;
  const post = t.mock.method(settlement, 'settle', async () => true);
  post.mock.mockImplementationOnce(async () => {
    await redis.xgroup('DESTROY', name, group);
    await redis.xgroup('CREATE', name, group, '0');
    return true;
  });
  await handleDelivery(redis, worker, delivery);
  assert.equal(await redis.xlen(name), 1);
  const [[, [replayed]]] = await redis.xreadgroup('GROUP', group, replacement.consumerName, 'STREAMS', name, '>');
  assert.equal(replayed[0], id);
  await handleDelivery(redis, replacement, replayed);
  assert.equal(await redis.xlen(name), 0);
});

test('stale and repeated attempts cannot duplicate a malformed settlement dead letter', options, async t => {
  const { redis, name, dlq, worker, replacement, delivery, id, claim, owner } = await pending(t, 'private-id');
  await claim();
  await handleDelivery(redis, worker, delivery);
  assert.equal(await redis.xlen(dlq), 0);
  assert.equal(await owner(), replacement.consumerName);
  await handleDelivery(redis, replacement, delivery);
  // Repeat after the successful finalization reply is lost.
  await handleDelivery(redis, replacement, delivery);
  assert.equal(await owner(), undefined);
  assert.equal(await redis.xlen(name), 0);
  assert.deepEqual((await redis.xrange(dlq, '-', '+')).map(([, fields]) => fields), [
    ['message_id', id, 'error', 'invalid payment id'],
  ]);
});

test('a failed dead-letter write leaves the original delivery recoverable', options, async t => {
  const { redis, name, dlq, worker, delivery, owner } = await pending(t, 'malformed');
  await redis.set(dlq, 'wrong-type');
  await assert.rejects(handleDelivery(redis, worker, delivery), /WRONGTYPE/);
  assert.equal(await owner(), worker.consumerName);
  assert.equal(await redis.xlen(name), 1);
  await redis.del(dlq);
  await handleDelivery(redis, worker, delivery);
  assert.equal(await owner(), undefined);
  assert.equal(await redis.xlen(dlq), 1);
});

test('a failed database posting stays pending and never enters the malformed queue', options, async t => {
  const paymentId = randomUUID();
  const { redis, name, dlq, worker, delivery, owner } = await pending(t, paymentId);
  const post = t.mock.method(settlement, 'settle', async () => false);
  await handleDelivery(redis, worker, delivery);
  assert.deepEqual(post.mock.calls[0].arguments, [{ payment_id: paymentId }]);
  assert.equal(await owner(), worker.consumerName);
  assert.equal(await redis.xlen(name), 1);
  assert.equal(await redis.xlen(dlq), 0);
});

test('a batch acknowledges posted payments and sends the rest through the single path', options, async t => {
  const first = randomUUID(), second = randomUUID(), refund = randomUUID();
  const { redis, name, dlq, worker, delivery } = await pending(t, first);
  for (const id of [second, refund, 'malformed', second]) await redis.xadd(name, '*', 'payment_id', id);
  const [[, rest]] = await redis.xreadgroup('GROUP', worker.consumerGroup, worker.consumerName, 'STREAMS', name, '>');
  const many = t.mock.method(settlement, 'settleMany', async () => new Set([first, second]));
  const one = t.mock.method(settlement, 'settle', async () => false);
  await handleBatch(redis, worker, [delivery, ...rest]);
  assert.deepEqual(many.mock.calls[0].arguments, [[first, second, refund]]);
  assert.deepEqual(one.mock.calls.map(call => call.arguments[0].payment_id), [refund]);
  // Only the unfinished refund stays pending. The malformed entry is a dead letter.
  const left = await redis.xrange(name, '-', '+');
  assert.deepEqual(left.map(([, fields]) => fields), [['payment_id', refund]]);
  assert.equal(await redis.xlen(dlq), 1);
});
