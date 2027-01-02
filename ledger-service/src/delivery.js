const settlement = require('./settlement');
const logger = require('./logger');
const tracing = require('./tracing');

// The stream has one consumer group. Check the owner and finish the handoff
// in one Redis operation so a late worker cannot remove a reclaimed entry.
const finalize = `
  local stream, dlq = KEYS[1], KEYS[2]
  local group, consumer, id, outcome = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
  local pending = redis.call('XPENDING', stream, group, id, id, 1)
  if not pending[1] or pending[1][2] ~= consumer then return 0 end
  if outcome == 'invalid' then
    -- A failed write must leave the source entry and pending record intact.
    redis.call('XADD', dlq, '*', 'message_id', id, 'error', 'invalid payment id')
  end
  redis.call('XACK', stream, group, id)
  redis.call('XDEL', stream, id)
  return 1
`;

function read([messageId, fields]) {
  // Only the payment ID reaches settlement. Trace context is diagnostic.
  let paymentId, traceparent;
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i] === 'payment_id') paymentId = fields[i + 1];
    if (fields[i] === 'traceparent') traceparent = fields[i + 1];
  }
  return { messageId, paymentId, traceparent };
}

// Post ordinary payments in one transaction. Refunds, repeats and anything the
// batch refuses take the single path, which decides whether to retain them.
async function handleBatch(redis, stream, deliveries) {
  const items = deliveries.map(read);
  const ids = [...new Set(items.map(item => item.paymentId).filter(settlement.isPaymentId))];
  let posted = new Set();
  if (ids.length > 1) {
    const work = settlement.settleMany(ids);
    const spans = items.filter(item => ids.includes(item.paymentId)).map(async item => {
      // Record a span only for payments this batch posted.
      if ((await work).has(item.paymentId)) await tracing.settle(item.traceparent, async () => true);
    });
    await Promise.all(spans);
    posted = await work;
  }
  const done = items.filter(item => posted.has(item.paymentId));
  if (done.length) {
    const pipeline = redis.pipeline();
    for (const { messageId } of done) {
      pipeline.eval(finalize, 2, stream.name, stream.name + ':dlq',
        stream.consumerGroup, stream.consumerName, messageId, 'processed');
    }
    for (const [error] of await pipeline.exec()) if (error) throw error;
  }
  for (const [index, item] of items.entries()) {
    if (!posted.has(item.paymentId)) await handleDelivery(redis, stream, deliveries[index]);
  }
}

async function handleDelivery(redis, { name, consumerGroup, consumerName }, delivery) {
  const { messageId, paymentId, traceparent } = read(delivery);
  const valid = settlement.isPaymentId(paymentId);
  if (valid && !await tracing.settle(traceparent, () => settlement.settle({ payment_id: paymentId }))) {
    logger.warn('Settlement failed, retaining for recovery', { messageId });
    return;
  }
  const finished = await redis.eval(finalize, 2, name, name + ':dlq',
    consumerGroup, consumerName, messageId, valid ? 'processed' : 'invalid');
  if (!finished) logger.debug('Settlement delivery no longer owned', { messageId });
}

module.exports = { handleBatch, handleDelivery };
