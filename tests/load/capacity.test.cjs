const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseArgs,
  stats,
  backlogGrowthLimit,
  evaluateStep,
  summarizeBottleneck,
  formatMarkdown,
} = require('./capacity.cjs');

test('parseArgs defaults to smoke mode and rejects non-loopback targets', () => {
  const opts = parseArgs([], {});
  assert.equal(opts.mode, 'smoke');
  assert.deepEqual(opts.steps, [5, 10, 20]);
  assert.equal(opts.stepSeconds, 15);
  assert.equal(opts.settlementP95LimitMs, 5000);

  const full = parseArgs(['--mode=full', '--docker-stats', '--steps=20,50,100'], {});
  assert.equal(full.mode, 'full');
  assert.equal(full.dockerStats, true);
  assert.deepEqual(full.steps, [20, 50, 100]);

  assert.throws(() => parseArgs(['--gateway-url=https://example.org'], {}), /localhost|127\.0\.0\.1/);
  assert.throws(() => parseArgs(['--prometheus-url=http://10.0.0.5:9090'], {}), /localhost|127\.0\.0\.1/);
  assert.throws(() => parseArgs(['--mode=invalid'], {}), /Invalid --mode/);
});

test('stats computes p50, p95, p99 and max cleanly', () => {
  assert.deepEqual(stats([]), { count: 0, p50: null, p95: null, p99: null, max: null });
  const values = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.deepEqual(stats(values), { count: 100, p50: 50, p95: 95, p99: 99, max: 100 });
});

test('evaluateStep requires low errors, bounded p95, and non-growing backlog', () => {
  const base = {
    targetRate: 40,
    offered: 1200,
    dropped: 0,
    errors: { total: 0 },
    settlementMs: { p95: 1200 },
    backlog: { lateDelta: 4 },
  };
  assert.equal(backlogGrowthLimit(40), 20);
  assert.equal(evaluateStep(base, 5000).sustained, true);

  const slow = { ...base, settlementMs: { p95: 5500 } };
  const slowVerdict = evaluateStep(slow, 5000);
  assert.equal(slowVerdict.sustained, false);
  assert.match(slowVerdict.reasons.join(' '), /settlement p95/);

  const growing = { ...base, backlog: { lateDelta: 35 } };
  const growingVerdict = evaluateStep(growing, 5000);
  assert.equal(growingVerdict.sustained, false);
  assert.match(growingVerdict.reasons.join(' '), /late backlog/);

  const errHeavy = { ...base, errors: { total: 50 } };
  const errVerdict = evaluateStep(errHeavy, 5000);
  assert.equal(errVerdict.sustained, false);
  assert.match(errVerdict.reasons.join(' '), /error\+drop/);
});

test('summarizeBottleneck picks the slowest stage by p95', () => {
  const step = {
    stagesMs: {
      fraud: { p95: 3200 },
      provider: { p95: 180 },
      ledger: { p95: 450 },
    },
  };
  assert.equal(summarizeBottleneck(step), 'fraud');
  assert.equal(summarizeBottleneck({ stagesMs: { fraud: { p95: null } } }), null);
});

test('formatMarkdown marks smoke output and includes key table columns', () => {
  const md = formatMarkdown({
    mode: 'smoke',
    gitSha: 'abc1234',
    startedAt: '2027-01-02T00:00:00.000Z',
    config: { stepSeconds: 15, settlementP95LimitMs: 5000 },
    maxSustainedRate: 10,
    firstUnsustainedRate: 20,
    firstUnsustainedReasons: ['settlement p95 6000 ms > 5000 ms'],
    bottleneckStage: 'fraud',
    reconciliation: { settled: 100, accepted: 100, issues: 0 },
    integrityPassed: true,
    steps: [
      {
        targetRate: 10,
        offeredRate: 10,
        acceptedRate: 10,
        httpMs: { p50: 10, p95: 20, p99: 30 },
        settlementMs: { p50: 400, p95: 800, p99: 900 },
        stagesMs: { fraud: { p95: 200 }, provider: { p95: 150 }, ledger: { p95: 350 } },
        errors: { total: 0 },
        dropped: 0,
        backlog: { lateDelta: 0 },
        queue: { maxOutbox: { fraud_check: { count: 2, oldestDueSeconds: 0.4 } } },
        cpu: { 'fintech-gateway': { cpuPct: 12.5 } },
        verdict: { sustained: true },
      },
    ],
  });
  assert.match(md, /do \*\*not\*\* estimate maximum capacity/);
  assert.match(md, /\| Target\/s \| Offered\/s \| Accepted\/s \|/);
  assert.match(md, /10\/20\/30/);
  assert.match(md, /400\/800\/900/);
  assert.match(md, /gateway 12\.5%/);
});
