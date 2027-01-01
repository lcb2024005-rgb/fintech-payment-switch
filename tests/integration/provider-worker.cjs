// Child process for recovery.test.cjs. Never load the network provider SDK.
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const gateway = createRequire(require.resolve('../../gateway/package.json'));
const mode = process.argv[2];

if (!['crash','recover'].includes(mode) || process.env.NODE_ENV !== 'test' ||
    !process.env.TEST_DATABASE_URL || process.env.DATABASE_URL !== process.env.TEST_DATABASE_URL ||
    !/^-c search_path=recovery_[a-f0-9]{32},public$/.test(process.env.PGOPTIONS) ||
    process.env.DISPATCH_LANE !== 'charges') {
  throw Error('Run the provider crash drill through the isolated recovery suite');
}

const { Client } = gateway('pg');
const provider = new Client({connectionString:process.env.TEST_DATABASE_URL});

// The provider's record survives a worker process exit. A retry with the same key
// and parameters returns the original reference. Changed inputs are refused.
const create = prefix => async (request, { idempotencyKey }) => {
  const { rows: [receipt] } = await provider.query(`
    INSERT INTO test_provider_receipts(provider_key,request,reference) VALUES ($1,$2,$3)
    ON CONFLICT (provider_key) DO UPDATE SET calls=test_provider_receipts.calls+1
      WHERE test_provider_receipts.request=excluded.request
    RETURNING reference`, [idempotencyKey,request,prefix+randomUUID()]);
  if (!receipt) throw Error('Idempotency key reused with changed parameters');
  if (mode === 'crash') process.exit(73); // No return, cleanup or lease release.
  return {...request, id:receipt.reference, status:'succeeded', currency:'usd', livemode:false,
    ...(prefix === 'pi_' ? {amount_received:request.amount} : {})};
};

require.cache[gateway.resolve('./src/config/stripe')] = {exports:{
  paymentIntents: {create:create('pi_')},
  refunds: {create:create('re_')},
}};

async function run() {
  await provider.connect();
  if (mode === 'crash') {
    gateway('./src/worker');
    return;
  }
  // The replacement runs exactly one batch, then releases its connections.
  const claimed = await gateway('./src/services/outboxDispatcher').processBatch('charges');
  if (claimed !== 1) throw Error('Expected exactly one expired lease');
  await provider.end();
  await gateway('./src/config/database').pool.end();
}

run().catch(err => {
  console.error(err.message);
  process.exit(1);
});
