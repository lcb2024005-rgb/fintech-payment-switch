// =============================================================================
// Settlement Engine Unit Tests
// =============================================================================
// Runs settle() against a scripted PostgreSQL client. No database needed.
// Run: npm test (from ledger-service/)
// =============================================================================

process.env.LOG_LEVEL = 'error';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { settle, pool } = require('../src/settlement');

const PAYMENT_ID = '11111111-1111-4111-8111-111111111111';
const SENDER = 'aaaa0000-0000-4000-b000-000000000001';
const RECIPIENT = 'bbbb0000-0000-4000-b000-000000000002';

const completedEntry = (overrides = {}) => ({
  payment_id: PAYMENT_ID,
  sender_id: SENDER,
  recipient_id: RECIPIENT,
  amount: '12.34',
  currency: 'USD',
  status: 'completed',
  fraud_score: '0.1200',
  stripe_payment_intent_id: 'sim_' + PAYMENT_ID,
  ...overrides,
});

let calls;
let released;

// Answers each SQL statement from a small script. `fail` makes a matching
// statement throw, to simulate constraint violations.
function scriptClient({ entry, walletCount = 2, fail } = {}) {
  calls = [];
  released = 0;
  pool.connect = async () => ({
    async query(sql, params = []) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (fail && fail.test(sql)) throw new Error('simulated failure');
      if (/FROM ledger_entries/.test(sql)) return { rows: entry ? [entry] : [], rowCount: entry ? 1 : 0 };
      if (/FROM wallets/.test(sql)) return { rows: [], rowCount: walletCount };
      if (/UPDATE wallets/.test(sql)) return { rows: [], rowCount: walletCount };
      return { rows: [], rowCount: 1 };
    },
    release() { released += 1; },
  });
}

const statements = () => calls.map(c => c.sql);
const ran = pattern => statements().some(sql => pattern.test(sql));

beforeEach(() => scriptClient());

test('rejects a malformed payment id without touching the database', async () => {
  let connected = false;
  pool.connect = async () => { connected = true; };

  assert.equal(await settle({ payment_id: 'not-a-uuid' }), false);
  assert.equal(await settle({}), false);
  assert.equal(connected, false);
});

test('posts one debit, one credit and one settlement record for a completed payment', async () => {
  scriptClient({ entry: completedEntry() });

  assert.equal(await settle({ payment_id: PAYMENT_ID }), true);

  const sql = statements();
  assert.equal(sql[0], 'BEGIN');
  assert.equal(sql.at(-1), 'COMMIT');
  assert.ok(ran(/FROM ledger_entries .* FOR UPDATE/), 'payment row is locked');
  assert.ok(ran(/FROM wallets .* ORDER BY user_id FOR UPDATE/), 'wallets are locked in a stable order');

  const update = calls.find(c => /UPDATE wallets .* FROM journal_postings/.test(c.sql));
  assert.deepEqual(update.params, [[PAYMENT_ID]]);
  assert.equal(calls.filter(c => /INSERT INTO settlements/.test(c.sql)).length, 1);
  assert.ok(ran(/SET status='settled'/));
  assert.equal(released, 1);
});

test('reads amount and accounts from PostgreSQL, never from the stream message', async () => {
  scriptClient({ entry: completedEntry() });

  await settle({ payment_id: PAYMENT_ID, amount: '999999.99', recipient_id: SENDER });

  const receipt = calls.find(c => /INSERT INTO settlements/.test(c.sql));
  assert.deepEqual(receipt.params, [PAYMENT_ID, SENDER, RECIPIENT, '12.34', 'USD', '0.1200']);
});

for (const status of ['pending', 'approved', 'processing', 'blocked', 'failed', 'settled']) {
  test(`acknowledges but never posts a payment in status ${status}`, async () => {
    scriptClient({ entry: completedEntry({ status }) });

    assert.equal(await settle({ payment_id: PAYMENT_ID }), true);
    assert.ok(ran(/^ROLLBACK$/));
    assert.ok(!ran(/UPDATE wallets/));
    assert.ok(!ran(/INSERT INTO settlements/));
  });
}

test('acknowledges an unknown payment without posting', async () => {
  scriptClient({ entry: null });

  assert.equal(await settle({ payment_id: PAYMENT_ID }), true);
  assert.ok(!ran(/UPDATE wallets/));
});

for (const [name, overrides] of [
  ['provider reference', { stripe_payment_intent_id: null }],
  ['fraud score', { fraud_score: null }],
  ['USD currency', { currency: 'EUR' }],
  ['distinct accounts', { recipient_id: SENDER }],
]) {
  test(`retains the message when the payment lacks ${name}`, async () => {
    scriptClient({ entry: completedEntry(overrides) });

    assert.equal(await settle({ payment_id: PAYMENT_ID }), false);
    assert.ok(ran(/^ROLLBACK$/));
    assert.ok(!ran(/UPDATE wallets/));
  });
}

test('retains the message when a wallet is missing', async () => {
  scriptClient({ entry: completedEntry(), walletCount: 1 });

  assert.equal(await settle({ payment_id: PAYMENT_ID }), false);
  assert.ok(!ran(/UPDATE wallets/));
});

test('rolls back the whole posting when the debit violates the balance check', async () => {
  scriptClient({ entry: completedEntry(), fail: /UPDATE wallets/ });

  assert.equal(await settle({ payment_id: PAYMENT_ID }), false);
  assert.ok(ran(/^ROLLBACK$/));
  assert.ok(!ran(/^COMMIT$/));
  assert.equal(released, 1);
});

test('rolls back when a concurrent worker already inserted the settlement', async () => {
  scriptClient({ entry: completedEntry(), fail: /INSERT INTO settlements/ });

  assert.equal(await settle({ payment_id: PAYMENT_ID }), false);
  assert.ok(!ran(/UPDATE wallets/));
  assert.ok(!ran(/^COMMIT$/));
});
