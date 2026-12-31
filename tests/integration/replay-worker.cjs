// Separate module cache and connection pool per gateway. Exercise the write
// controller after authentication so checkouts count transactions only.
const { parentPort, workerData } = require('node:worker_threads');
const assert = require('node:assert/strict');
const gateway = require('node:module').createRequire(require.resolve('../../gateway/package.json'));
const { pool } = gateway('./src/config/database');
const { createPayment } = gateway('./src/controllers/paymentController');
const { sender, recipientId, key, count } = workerData;

async function burst() {
  let checkouts = 0;
  pool.on('acquire', () => checkouts++);
  try {
    const calls = Array.from({ length: count }, (_, i) => {
      const body = i%2 ? { recipientId, amount:'2.34' } : { amount:'2.34', recipientId };
      const req = { user:{id:sender}, idempotencyKey:key, body };
      const res = {
        status(code) { assert.equal(code,201); return this; },
        json(response) { return response.payment.id; },
      };
      return createPayment(req,res,err => { throw err; });
    });
    const queued = pool.waitingCount;
    const ids = await Promise.all(calls);
    assert.equal(new Set(ids).size,1);
    return { id:ids[0], checkouts, queued };
  } finally {
    await pool.end();
  }
}

burst().then(result => parentPort.postMessage(result));
