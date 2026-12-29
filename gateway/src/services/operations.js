const { query } = require('../config/database');
const { redis } = require('../config/redis');
const config = require('../config');

// A legacy payment finished at 'completed'. Only v2 entries continue to settlement.
const overdue = `type IN ('payment','refund') AND metadata->>'flow'='v2' AND status IN ('approved','pending','processing','completed')
  AND created_at < now() - interval '15 minutes'`;

// A stream-scoped heartbeat is refreshed by the consumer loop, independent of
// the HTTP process. One healthy replica can keep its consumer group available.
async function snapshot() {
  const ledger = process.env.LEDGER_STREAM_NAME || 'ledger:settlements';
  const [{ rows: [counts] }, signals] = await Promise.all([
    query(`SELECT
      (SELECT count(*)::int FROM ledger_entries WHERE ${overdue}) AS stalled,
      (SELECT count(*)::int FROM outbox_events WHERE status='failed') AS failed,
      (SELECT coalesce(extract(epoch FROM now()-min(next_attempt_at)),0)::int
        FROM outbox_events WHERE status='pending' AND next_attempt_at <= now()) AS lag`),
    Promise.all([
      redis.get(config.fraudStream.name + ':heartbeat'),
      redis.get(ledger + ':heartbeat'),
      redis.xlen(process.env.DLQ_STREAM_NAME || 'fraud:dlq'),
      redis.xlen(ledger + ':dlq'),
    ]).catch(() => null)
  ]);
  const workers = { fraud: !!signals?.[0], ledger: !!signals?.[1] };
  const deadLetters = signals ? Number(signals[2]) + Number(signals[3]) : null;
  const alerts = [];
  if (!signals) alerts.push('Redis is unavailable. Worker status is unknown.');
  else for (const [name, healthy] of Object.entries(workers)) {
    if (!healthy) alerts.push('Missing ' + name + ' worker heartbeat');
  }
  if (counts.stalled) alerts.push(counts.stalled + ' outstanding for over 15 minutes');
  if (counts.failed) alerts.push(counts.failed + ' quarantined provider jobs');
  if (counts.lag > 60) alerts.push('Dispatch is ' + counts.lag + ' seconds overdue');
  if (deadLetters) alerts.push(deadLetters + ' messages in dead-letter queues');
  return { ...counts, redis: !!signals, workers, deadLetters, alerts, checkedAt: new Date() };
}

module.exports = { snapshot, overdue };
