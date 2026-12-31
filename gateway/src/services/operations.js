const { query } = require('../config/database');
const { redis } = require('../config/redis');
const config = require('../config');
const lanes = require('./dispatchLanes');

// A legacy payment finished at 'completed'. Only v2 entries continue to settlement.
const overdue = `type IN ('payment','refund') AND metadata->>'flow'='v2' AND status IN ('approved','pending','processing','completed')
  AND created_at < now() - interval '15 minutes'`;

// Take the oldest due row per lane. A future lease or retry is not overdue.
const lagSeconds = ({ filter }) => `COALESCE((
  SELECT floor(extract(epoch FROM now()-next_attempt_at))::int
  FROM outbox_events WHERE status='pending' AND next_attempt_at <= now() AND ${filter}
  ORDER BY next_attempt_at,created_at LIMIT 1
),0)`;

// A stream-scoped heartbeat is refreshed by the consumer loop, independent of
// the HTTP process. One healthy replica can keep its consumer group available.
async function snapshot() {
  const ledger = process.env.LEDGER_STREAM_NAME || 'ledger:settlements';
  const [result, signals] = await Promise.all([
    query(`SELECT
      (SELECT count(*)::int FROM ledger_entries WHERE ${overdue}) AS stalled,
      (SELECT count(*)::int FROM outbox_events WHERE status='failed') AS failed,
      ${lagSeconds(lanes.charges)} AS charges,
      ${lagSeconds(lanes.streams)} AS streams`),
    Promise.all([
      redis.get(config.fraudStream.name + ':heartbeat'),
      redis.get(ledger + ':heartbeat'),
      redis.xlen(process.env.DLQ_STREAM_NAME || 'fraud:dlq'),
      redis.xlen(ledger + ':dlq'),
    ]).catch(() => null)
  ]);
  const { stalled, failed, charges, streams } = result.rows[0];
  const workers = { fraud: !!signals?.[0], ledger: !!signals?.[1] };
  const deadLetters = signals ? Number(signals[2]) + Number(signals[3]) : null;
  const alerts = [];
  if (!signals) alerts.push('Redis is unavailable. Worker status is unknown.');
  else for (const [name, healthy] of Object.entries(workers)) {
    if (!healthy) alerts.push('Missing ' + name + ' worker heartbeat');
  }
  if (stalled) alerts.push(stalled + ' outstanding for over 15 minutes');
  if (failed) alerts.push(failed + ' quarantined provider jobs');
  if (charges > 60) alerts.push('Charges and refunds are up to ' + charges + ' seconds overdue');
  if (streams > 60) alerts.push('Stream publication is up to ' + streams + ' seconds overdue');
  if (deadLetters) alerts.push(deadLetters + ' messages in dead-letter queues');
  return {
    stalled, failed, lag: Math.max(charges, streams), dispatchLagSeconds: { charges, streams },
    redis: !!signals, workers, deadLetters, alerts, checkedAt: new Date(),
  };
}

module.exports = { snapshot, overdue };
