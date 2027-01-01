// Apply only at the PostgreSQL boundary. A socket reset from Redis or a
// payment provider must not instruct the wallet to retry a database outage.
const unavailable = new Set([
  '08000', '08001', '08003', '08006', '08007', // connection lost or outcome unknown
  '57P01', '57P02', '57P03', '53300', // shutdown, startup or too many clients
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
]);

// pg and pg-pool emit some connection errors without a SQLSTATE or errno.
const connectionMessages = new Set([
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
  'timeout exceeded when trying to connect',
  'Client has encountered a connection error and is not queryable',
]);

class DatabaseUnavailable extends Error {}

function databaseError(err) {
  if (unavailable.has(err.code) || (!err.code && connectionMessages.has(err.message))) {
    return new DatabaseUnavailable('Database temporarily unavailable', { cause: err });
  }
  return err;
}

module.exports = { databaseError, DatabaseUnavailable };
