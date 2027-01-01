// =============================================================================
// PostgreSQL Connection Pool
// =============================================================================
// Manages a pg.Pool instance with configurable pool size, idle timeout,
// and connection timeout. Exports query helper and pool reference.
// =============================================================================

const { Pool } = require('pg');
const config = require('./index');
const logger = require('../utils/logger');
const { databaseError, DatabaseUnavailable } = require('../utils/databaseError');

const pool = new Pool({
  connectionString: config.database.url,
  max: config.database.poolSize,
  idleTimeoutMillis: config.database.idleTimeoutMs,
  connectionTimeoutMillis: config.database.connectionTimeoutMs,
});

// Log pool events
pool.on('connect', () => {
  logger.debug('New PostgreSQL client connected');
});

pool.on('error', (err) => {
  logger.error('Unexpected PostgreSQL pool error', { error: err.message });
});

/**
 * Execute a parameterized SQL query.
 * @param {string} text - SQL query string with $1, $2, ... placeholders
 * @param {Array} params - Parameter values
 * @returns {Promise<import('pg').QueryResult>}
 */
const query = async (text, params) => {
  const start = Date.now();
  const result = await pool.query(text, params).catch(err => { throw databaseError(err); });
  const duration = Date.now() - start;
  logger.debug('Executed query', { text: text.substring(0, 80), duration: `${duration}ms`, rows: result.rowCount });
  return result;
};

/**
 * Check out a transaction client. pg-pool removes its idle error listener
 * during checkout. A broken socket can both reject a query and emit an
 * error event, including between statements. Discard that connection.
 */
const getClient = async () => {
  const client = await pool.connect().catch(err => { throw databaseError(err); });
  let failure;
  const disconnected = err => { failure = err; };
  client.on('error', disconnected);
  return {
    async query(text, params) {
      try {
        return await client.query(text, params);
      } catch (err) {
        const error = databaseError(err);
        if (error instanceof DatabaseUnavailable) failure = err;
        throw error;
      }
    },
    release(err) {
      client.off('error', disconnected);
      client.release(err || failure);
    },
  };
};

/**
 * Check database connectivity.
 * @returns {Promise<boolean>}
 */
const healthCheck = async () => {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
};

async function transaction(work) {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, getClient, healthCheck, transaction };
