const { query } = require('../config/database');
const { redis } = require('../config/redis');
const config = require('../config');
const lanes = require('./dispatchLanes');

// A legacy payment finished at 'completed'. Only v2 entries continue to settlement.
const overdue = `type IN ('payment','refund') AND metadata->>'flow'='v2' AND status IN ('approved','pending','processing','completed')
  AND metadata->>'chargeback' IS NULL AND created_at < now() - interval '15 minutes'`;

// Take the oldest due row per lane. A future lease or retry is not overdue.
const lagSeconds = ({ filter }) => `COALESCE((
  SELECT floor(extract(epoch FROM now()-next_attempt_at))::int
  FROM outbox_events WHERE status='pending' AND next_attempt_at <= now() AND ${filter}
  ORDER BY next_attempt_at,created_at LIMIT 1
),0)`;

// Both single-group consumers atomically XACK and XDEL finalized entries. Read
// the size, oldest remaining ID and server clock without returning any fields.
const streamProbe = `
  local count = redis.call('XLEN', KEYS[1])
  if count == 0 then return {0, 0} end
  local first = redis.call('XRANGE', KEYS[1], '-', '+', 'COUNT', 1)
  local published = tonumber(string.match(first[1][1], '^%d+'))
  local clock = redis.call('TIME')
  local now = tonumber(clock[1])*1000 + math.floor(tonumber(clock[2])/1000)
  return {count, math.max(0, math.floor((now-published)/1000))}`;

async function backlog(stream) {
  try {
    const [entries, oldestSeconds] = await redis.eval(streamProbe,1,stream);
    return { entries, oldestSeconds };
  } catch {
    // A failed read on one stream must not conceal the other group's backlog.
    return null;
  }
}

// A stream-scoped heartbeat is refreshed by the consumer loop, independent of
// the HTTP process. One healthy replica can keep its consumer group available.
async function snapshot() {
  const ledger = process.env.LEDGER_STREAM_NAME || 'ledger:settlements';
  const [result, signals, fraudQueue, ledgerQueue] = await Promise.all([
    query(`SELECT
      (SELECT count(*)::int FROM ledger_entries WHERE ${overdue}) AS stalled,
      (SELECT count(*)::int FROM outbox_events WHERE status='failed') AS failed,
      (SELECT count(*)::int FROM chargebacks WHERE status='open' AND problem IS NOT NULL) AS unfunded,
      (SELECT count(*)::int FROM provider_exceptions WHERE resolved_at IS NULL) AS exceptions,
      ${lagSeconds(lanes.charges)} AS charges,
      ${lagSeconds(lanes.streams)} AS streams`),
    Promise.all([
      redis.get(config.fraudStream.name + ':heartbeat'),
      redis.get(ledger + ':heartbeat'),
      redis.xlen(process.env.DLQ_STREAM_NAME || 'fraud:dlq'),
      redis.xlen(ledger + ':dlq'),
    ]).catch(() => null),
    backlog(config.fraudStream.name),
    backlog(ledger),
  ]);
  const { stalled, failed, unfunded, exceptions, charges, streams } = result.rows[0];
  const workers = { fraud: !!signals?.[0], ledger: !!signals?.[1] };
  const streamBacklog = { fraud: fraudQueue, ledger: ledgerQueue };
  const deadLetters = signals ? Number(signals[2]) + Number(signals[3]) : null;
  const alerts = [];
  if (!signals) alerts.push('Redis is unavailable. Worker status is unknown.');
  else for (const [name, healthy] of Object.entries(workers)) {
    if (!healthy) alerts.push('Missing ' + name + ' worker heartbeat');
    const queue = streamBacklog[name];
    if (!queue) alerts.push('Cannot read the ' + name + ' stream backlog');
    else if (queue.oldestSeconds > 30) {
      alerts.push('Oldest ' + name + ' message has waited ' + queue.oldestSeconds + ' seconds for completion');
    }
  }
  if (stalled) alerts.push(stalled + ' outstanding for over 15 minutes');
  if (failed) alerts.push(failed + ' quarantined provider jobs');
  if (unfunded) alerts.push(unfunded + ' chargebacks without enough money held');
  if (exceptions) alerts.push(exceptions + ' differences from provider records');
  if (charges > 60) alerts.push('Charges and refunds are up to ' + charges + ' seconds overdue');
  if (streams > 60) alerts.push('Stream publication is up to ' + streams + ' seconds overdue');
  if (deadLetters) alerts.push(deadLetters + ' messages in dead-letter queues');
  return {
    stalled, failed, unfunded, exceptions, lag: Math.max(charges, streams), dispatchLagSeconds: { charges, streams },
    redis: !!(signals && fraudQueue && ledgerQueue), workers, streamBacklog, deadLetters, alerts, checkedAt: new Date(),
  };
}

module.exports = { snapshot, overdue };
