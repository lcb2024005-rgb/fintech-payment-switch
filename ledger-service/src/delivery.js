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

async function handleDelivery(redis, { name, consumerGroup, consumerName }, [messageId, fields]) {
  // Only the payment ID reaches settlement. Trace context is diagnostic.
  let paymentId, traceparent;
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i] === 'payment_id') paymentId = fields[i + 1];
    if (fields[i] === 'traceparent') traceparent = fields[i + 1];
  }

  const valid = settlement.isPaymentId(paymentId);
  if (valid && !await tracing.settle(traceparent, () => settlement.settle({ payment_id: paymentId }))) {
    logger.warn('Settlement failed, retaining for recovery', { messageId });
    return;
  }
  const finished = await redis.eval(finalize, 2, name, name + ':dlq',
    consumerGroup, consumerName, messageId, valid ? 'processed' : 'invalid');
  if (!finished) logger.debug('Settlement delivery no longer owned', { messageId });
}

module.exports = { handleDelivery };
