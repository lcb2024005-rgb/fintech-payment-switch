const http = require('node:http');

module.exports = function workerProbe(dispatcher, redis) {
  return http.createServer((req, res) => {
    const ready = dispatcher.healthy() && (!redis || redis.status === 'ready');
    if (req.url === '/health') return res.writeHead(ready ? 200 : 503).end();
    if (req.url !== '/metrics') return res.writeHead(404).end();
    // Keep a failed dependency distinguishable from a failed scrape.
    res.writeHead(200, {'Content-Type':'text/plain; version=0.0.4; charset=utf-8'});
    res.end('# HELP payment_dispatcher_ready Recent outbox poll and required dependencies ready.\n' +
      '# TYPE payment_dispatcher_ready gauge\n' +
      'payment_dispatcher_ready ' + Number(ready) + '\n');
  });
};
