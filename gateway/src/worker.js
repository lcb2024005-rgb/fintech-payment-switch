// Workers expose a loopback probe unless explicitly configured for network scrapes.
const workerProbe = require('./services/workerProbe');
const mode = process.env.DISPATCH_LANE || 'all';
require('./config').validateWorker(mode);
const dispatcher = require('./services/outboxDispatcher');
const { pool } = require('./config/database');
const redis = mode === 'charges' ? null : require('./config/redis').redis;
const logger = require('./utils/logger');

dispatcher.start(mode);
logger.info('Dispatcher started', { mode });

const probe = workerProbe(dispatcher, redis);
if (process.env.WORKER_PROBE_PORT) {
  probe.listen(Number(process.env.WORKER_PROBE_PORT), process.env.WORKER_PROBE_HOST || '127.0.0.1');
}

let draining = false;
async function shutdown() {
  if (draining) return;
  draining = true;
  if (probe.listening) probe.close();
  const timeout = setTimeout(() => process.exit(1), 115000);
  timeout.unref();
  try {
    await dispatcher.stop();
    await require('./services/tracing').shutdown();
    await pool.end();
    redis?.disconnect();
  } catch (err) {
    logger.error('Worker shutdown failed', { error: err.message });
    process.exitCode = 1;
  }
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
