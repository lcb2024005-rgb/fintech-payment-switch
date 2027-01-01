const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.LOG_LEVEL = 'error';

test('a transient error rebuilding a lost group does not terminate settlement or skip pending work',
  { timeout: 10000 }, async () => {
    const starts = [];
    const readiness = [];
    let connections = 0, creates = 0, heartbeats = 0;
    const { ledgerStream } = require('../src/config');
    const redisPath = require.resolve('ioredis');
    require('ioredis');
    const original = require.cache[redisPath].exports;
    // A group disappears mid-scan. Redis drops the next CREATE reply, then
    // reports that the group already exists when the worker retries.
    require.cache[redisPath].exports = class {
      constructor() { connections++; }
      on() {}
      disconnect() {}
      async quit() {}
      async ping() { return 'PONG'; }
      async xgroup(...args) {
        readiness.push(await consumer.redisHealthCheck());
        assert.deepEqual(args, ['CREATE',ledgerStream.name,ledgerStream.consumerGroup,'0','MKSTREAM']);
        creates++;
        if (creates === 2) throw Object.assign(Error('Lost CREATE reply'), {code:'ECONNRESET'});
        if (creates === 3) throw Error('BUSYGROUP Consumer Group name already exists');
      }
      async xautoclaim(stream, group, name, idle, cursor) {
        starts.push(cursor);
        if (starts.length === 2) throw Error('NOGROUP No such consumer group');
        return ['10-0', []];
      }
      async xreadgroup() { return null; }
      async set() {
        readiness.push(await consumer.redisHealthCheck());
        if (++heartbeats === 2) await consumer.stop();
      }
    };
    const consumer = require('../src/consumer');
    try {
      await consumer.start();
      assert.equal(creates,3);
      assert.equal(connections,1);
      assert.deepEqual(starts,['0-0','10-0','0-0']);
      assert.equal(heartbeats,2);
      assert.deepEqual(readiness,[false,true,false,false,true]);
      assert.equal(await consumer.redisHealthCheck(),false);
    } finally {
      require.cache[redisPath].exports = original;
    }
  });
