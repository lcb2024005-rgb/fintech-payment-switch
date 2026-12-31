// Use the gateway image as an independent worker with an optional local probe.
const http = require('node:http');
const mode = process.env.DISPATCH_LANE || 'all';
require('./config').validateWorker(mode);
const dispatcher = require('./services/outboxDispatcher');
const { pool } = require('./config/database');
const redis = mode === 'charges' ? null : require('./config/redis').redis;
const logger = require('./utils/logger');

dispatcher.start(mode);
logger.info('Dispatcher started', { mode });

const probe = http.createServer((req, res) => {
  const ok = dispatcher.healthy() && (!redis || redis.status === 'ready');
  res.writeHead(req.url !== '/health' ? 404 : ok ? 200 : 503).end();
});
if (process.env.WORKER_PROBE_PORT) probe.listen(Number(process.env.WORKER_PROBE_PORT), '127.0.0.1');

let draining = false;
async function shutdown() {
  if (draining) return;
  draining = true;
  if (probe.listening) probe.close();
  const timeout = setTimeout(() => process.exit(1), 115000);
  timeout.unref();
  try {
    await dispatcher.stop();
    await pool.end();
    redis?.disconnect();
  } catch (err) {
    logger.error('Worker shutdown failed', { error: err.message });
    process.exitCode = 1;
  }
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
