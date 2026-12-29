const { query } = require('../config/database');
const { redis } = require('../config/redis');
const { charge } = require('./charge');
const { processRefund } = require('./refund');
const config = require('../config');
const logger = require('../utils/logger');

const streams = {
  fraud_check: { name: config.fraudStream.name, expected: 'pending' },
  settlement: { name: process.env.LEDGER_STREAM_NAME || 'ledger:settlements', expected: 'completed' },
};
const batchSize = 16;
let timer;
let active;

// Creating a charge or refund again is only safe inside the provider's idempotency
// window. Work that already has a provider reference is just read back, and
// finished work is a no-op, so neither needs to be quarantined.
async function unsafeToRetry(row) {
  if (!row.expired) return false;
  const { rowCount } = await query(
    `SELECT 1 FROM ledger_entries WHERE payment_id=$1 AND status IN ('approved','processing')
       AND CASE type WHEN 'refund' THEN provider_refund_id ELSE stripe_payment_intent_id END IS NULL`,
    [row.payload.paymentId]);
  return rowCount > 0;
}

async function deliver(row) {
  const { paymentId } = row.payload;
  let status = 'processed';
  let delay = 0;
  try {
    if (['charge', 'refund'].includes(row.event_type)) {
      if (await unsafeToRetry(row)) {
        status = 'failed';
        logger.error('Reconcile expired provider operation manually', { paymentId });
      } else if (row.event_type === 'refund') {
        await processRefund(paymentId);
      } else {
        await charge(paymentId);
      }
    } else {
      const stream = streams[row.event_type];
      if (!stream) throw Error('Unknown event type');
      const pending = await query(
          `SELECT 1 FROM ledger_entries WHERE payment_id=$1 AND status=$2 AND type IN ('payment','refund')
           AND metadata->>'flow'='v2'`, [paymentId, stream.expected]);
      if (pending.rowCount) {
        await redis.xadd(stream.name, '*', 'payment_id', paymentId);
        // Verify durable progress later. A Redis restart cannot strand a payment.
        status = 'pending';
        delay = 300;
      }
    }
  } catch (err) {
    status = 'pending';
    delay = Math.min(300, 2 ** Math.min(row.attempts, 9));
    logger.warn('Delivery deferred', { paymentId, event: row.event_type, error: err.message });
  }
  // An expired lease may have been reclaimed. Do not overwrite the new owner's result.
  await query(
    `UPDATE outbox_events SET status=$2::varchar, next_attempt_at=NOW()+$3*INTERVAL '1 second',
       processed_at=CASE WHEN $2::varchar='processed' THEN NOW() END
     WHERE id=$1 AND attempts=$4 AND status='pending'`, [row.id, status, delay, row.attempts]);
}

async function processBatch() {
  // Claim with one short transaction. Never hold a connection during network I/O.
  const { rows } = await query(
    `WITH batch AS (
       SELECT id FROM outbox_events WHERE status='pending' AND next_attempt_at<=NOW()
       ORDER BY next_attempt_at,created_at LIMIT $1 FOR UPDATE SKIP LOCKED
     ) UPDATE outbox_events e SET next_attempt_at=NOW()+INTERVAL '3 minutes',
          attempts=COALESCE(attempts,0)+1
       FROM batch WHERE e.id=batch.id
       RETURNING e.*, e.created_at < NOW()-INTERVAL '23 hours' AS expired`, [batchSize]);
  const outcomes = await Promise.allSettled(rows.map(deliver));
  const failed = outcomes.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return rows.length;
}

function start() {
  if (timer) return;
  timer = setInterval(() => {
    if (active) return;
    active = (async () => {
      // Drain full batches immediately. A single timer bounds concurrent work.
      while (timer) {
        if (await processBatch() < batchSize) break;
      }
    })()
      .catch(err => logger.error('Outbox batch failed', { error: err.message }))
      .finally(() => { active = null; });
  }, 500);
}

async function stop() {
  clearInterval(timer);
  timer = null;
  await active;
}

module.exports = { start, stop, processBatch };
