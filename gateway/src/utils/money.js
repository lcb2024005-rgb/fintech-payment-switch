const validId = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);

// Stripe's test adapter and the demo wallets use two-decimal USD only.
function cents(value) {
  if (!['number', 'string'].includes(typeof value)) return null;
  const match = /^(0|[1-9]\d{0,5})(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0')) || null;
}

const decimal = n => Math.floor(n / 100) + '.' + String(n % 100).padStart(2, '0');

// Called after the sender wallet lock in a separate READ COMMITTED statement.
// That statement sees reservations committed while waiting for the lock.
const available = `w.balance - COALESCE((
  SELECT SUM(e.amount) FROM ledger_entries e
  WHERE e.sender_id=w.user_id AND e.type IN ('payment','refund') AND e.metadata->>'flow'='v2'
    AND e.status IN ('pending','approved','processing','completed')
),0)`;

module.exports = { validId, cents, decimal, available };
