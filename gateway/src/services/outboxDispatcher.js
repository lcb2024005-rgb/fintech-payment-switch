const { query } = require('../config/database');
const config = require('../config');
const logger = require('../utils/logger');
const tracing = require('./tracing');

const streams = {
  fraud_check: { name: config.fraudStream.name, expected: 'pending' },
  settlement: { name: process.env.LEDGER_STREAM_NAME || 'ledger:settlements', expected: 'completed' },
};
const lanes = {
  ...require('./dispatchLanes'),
  all: { filter: 'TRUE', size: 16 },
};
const loops = new Map();

async function quarantine(row) {
  // Serialize with a late reply from the previous lease holder. A bound
  // reference now needs a GET. A terminal payment needs no more work.
  const { rows: [job] } = await query(
    `WITH payment AS (
       SELECT status FROM ledger_entries WHERE payment_id=$1 FOR UPDATE
     ) UPDATE outbox_events e SET
       status=CASE p.status WHEN 'approved' THEN 'failed' WHEN 'processing' THEN 'pending' ELSE 'processed' END,
       next_attempt_at=now(),processed_at=CASE WHEN p.status NOT IN ('approved','processing') THEN now() END
     FROM payment p WHERE e.id=$2 AND e.attempts=$3 AND e.status='pending' RETURNING e.status`,
    [row.payload.paymentId, row.id, row.attempts]);
  if (job?.status === 'failed') logger.error('Provider job needs review', {
    paymentId: row.payload.paymentId, operation: row.event_type,
  });
}

async function deliver(row) {
  const { paymentId } = row.payload;
  let status = 'processed';
  let delay = 0;
  try {
    if (row.payload.chargebackId) {
      const wait = await require('./chargebacks').processChargeback(row.payload.chargebackId);
      if (wait) [status, delay] = ['pending', wait];
    } else if (row.event_type === 'charge' || row.event_type === 'refund') {
      const run = row.event_type === 'charge' ? require('./charge').charge : require('./refund').processRefund;
      if (await run(paymentId, row.expired) === 'quarantine') return quarantine(row);
    } else {
      const stream = streams[row.event_type];
      if (!stream) throw Error('Unknown event type');
      const pending = await query(
        `SELECT 1 FROM ledger_entries WHERE payment_id=$1 AND status=$2
           AND (type='payment' OR (type='refund' AND status='completed'))
           AND metadata->>'flow'='v2'`, [paymentId, stream.expected]);
      if (pending.rowCount) {
        const { redis } = require('../config/redis');
        const { traceparent } = tracing.carrier();
        await redis.xadd(stream.name, '*', 'payment_id', paymentId,
          ...(traceparent ? ['traceparent', traceparent] : []));
        // Verify durable progress later. A Redis restart cannot strand a payment.
        status = 'pending';
        delay = 300;
      }
    }
  } catch (err) {
    tracing.failed();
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

async function processBatch(lane = 'all') {
  if (!Object.hasOwn(lanes, lane)) throw Error('Unknown dispatch lane');
  const { filter, size } = lanes[lane];
  // Claim with one short transaction. Never hold a connection during network I/O.
  const { rows } = await query(
    `WITH batch AS (
       SELECT id FROM outbox_events WHERE status='pending' AND next_attempt_at<=NOW() AND ${filter}
       ORDER BY next_attempt_at,created_at LIMIT $1 FOR UPDATE SKIP LOCKED
     ) UPDATE outbox_events e SET next_attempt_at=NOW()+INTERVAL '3 minutes',
          attempts=COALESCE(attempts,0)+1
       FROM batch WHERE e.id=batch.id
       RETURNING e.*, e.created_at < NOW()-INTERVAL '23 hours' AS expired`, [size]);
  const loop = loops.get(lane);
  if (loop) loop.lastPoll = Date.now();
  const outcomes = await Promise.allSettled(rows.map(row => {
    const type = ['charge','refund','settlement','fraud_check'].includes(row.event_type) ? row.event_type : 'unknown';
    return tracing.run('dispatch.'+type, row.payload?.traceparent, () => deliver(row));
  }));
  const failed = outcomes.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return rows.length;
}

function start(mode = 'all') {
  if (!Object.hasOwn(lanes, mode)) throw Error('Unknown dispatch lane');
  for (const lane of mode === 'all' ? ['streams','charges'] : [mode]) {
    if (loops.has(lane)) continue;
    const loop = {};
    loops.set(lane, loop);
    loop.timer = setInterval(() => {
      if (loop.active) return;
      loop.active = (async () => {
        while (loops.get(lane) === loop) {
          if (await processBatch(lane) < lanes[lane].size) break;
        }
      })()
        .catch(err => logger.error('Outbox batch failed', { lane, error: err.message }))
        .finally(() => { loop.active = null; });
    }, 500);
  }
}

async function stop() {
  const draining = [...loops.values()];
  loops.clear();
  for (const loop of draining) clearInterval(loop.timer);
  await Promise.all(draining.map(loop => loop.active));
}

function healthy() {
  // Allow an in-flight SDK retry, but fail before the three-minute lease expires.
  return loops.size > 0 && [...loops.values()].every(loop => Date.now() - loop.lastPoll < 120000);
}

module.exports = { start, stop, processBatch, healthy };
