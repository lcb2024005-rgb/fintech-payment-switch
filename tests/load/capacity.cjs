// Stepped capacity test for a disposable local stack in simulated mode.
// Reuses gateway dependencies (pg, jsonwebtoken, reconcile) — no new load tool.
//
// Usage:
//   DATABASE_URL=postgresql://... JWT_SECRET=... node tests/load/capacity.cjs --mode=smoke
//   DATABASE_URL=postgresql://... JWT_SECRET=... node tests/load/capacity.cjs --mode=full --docker-stats
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');

const gatewayRequire = createRequire(require.resolve('../../gateway/package.json'));

function loadRuntimeDeps() {
  return {
    Pool: gatewayRequire('pg').Pool,
    jwt: gatewayRequire('jsonwebtoken'),
    reconcile: gatewayRequire('./src/services/reconcile').reconcile,
  };
}

const MODES = {
  smoke: {
    steps: [5, 10, 20],
    stepSeconds: 15,
    drainTimeoutSeconds: 180,
    settlementP95LimitMs: 5000,
    sampleIntervalMs: 2000,
  },
  full: {
    steps: [20, 40, 80, 120, 160, 200, 250],
    stepSeconds: 30,
    drainTimeoutSeconds: 300,
    settlementP95LimitMs: 5000,
    sampleIntervalMs: 2000,
  },
};

const LOOPBACK_URL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const AMOUNT_STR = '0.50';
const AMOUNT_CENTS = 50;
const SAFETY_OPEN_CAP = 5000;
const SAFETY_ERROR_RATE = 0.5;
const MAX_ERROR_AND_DROP_RATE = 0.02;

function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    mode: 'smoke',
    gatewayUrl: env.GATEWAY_URL || 'http://127.0.0.1:3000',
    prometheusUrl: env.PROMETHEUS_URL || '',
    outputJson: env.OUTPUT_JSON || 'capacity-results.json',
    outputMd: env.OUTPUT_MD || 'capacity-results.md',
    dockerStats: false,
    composeProject: env.COMPOSE_PROJECT_NAME || '',
    steps: null,
    stepSeconds: null,
    settlementP95LimitMs: null,
    drainTimeoutSeconds: null,
    requestTimeoutMs: 15000,
    sampleIntervalMs: null,
    pauseBetweenStepsMs: 2000,
  };

  for (const arg of argv) {
    if (arg === '--docker-stats') {
      opts.dockerStats = true;
    } else if (arg.startsWith('--compose-project=')) {
      opts.composeProject = arg.slice('--compose-project='.length);
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length);
    } else if (arg.startsWith('--gateway-url=')) {
      opts.gatewayUrl = arg.slice('--gateway-url='.length);
    } else if (arg.startsWith('--prometheus-url=')) {
      opts.prometheusUrl = arg.slice('--prometheus-url='.length);
    } else if (arg.startsWith('--output-json=')) {
      opts.outputJson = arg.slice('--output-json='.length);
    } else if (arg.startsWith('--output-md=')) {
      opts.outputMd = arg.slice('--output-md='.length);
    } else if (arg.startsWith('--steps=')) {
      opts.steps = arg
        .slice('--steps='.length)
        .split(',')
        .map((value) => Number(value.trim()))
        .filter((value) => Number.isFinite(value) && value > 0);
    } else if (arg.startsWith('--step-seconds=')) {
      opts.stepSeconds = Number(arg.slice('--step-seconds='.length));
    } else if (arg.startsWith('--settlement-p95-limit-ms=')) {
      opts.settlementP95LimitMs = Number(arg.slice('--settlement-p95-limit-ms='.length));
    } else if (arg.startsWith('--drain-timeout-seconds=')) {
      opts.drainTimeoutSeconds = Number(arg.slice('--drain-timeout-seconds='.length));
    } else if (arg.startsWith('--request-timeout-ms=')) {
      opts.requestTimeoutMs = Number(arg.slice('--request-timeout-ms='.length));
    } else if (arg.startsWith('--pause-ms=')) {
      opts.pauseBetweenStepsMs = Number(arg.slice('--pause-ms='.length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const preset = MODES[opts.mode];
  if (!preset) {
    throw new Error(`Invalid --mode "${opts.mode}". Expected smoke or full.`);
  }
  opts.steps = opts.steps && opts.steps.length ? opts.steps : [...preset.steps];
  opts.stepSeconds = opts.stepSeconds ?? preset.stepSeconds;
  opts.drainTimeoutSeconds = opts.drainTimeoutSeconds ?? preset.drainTimeoutSeconds;
  opts.settlementP95LimitMs = opts.settlementP95LimitMs ?? preset.settlementP95LimitMs;
  opts.sampleIntervalMs = opts.sampleIntervalMs ?? preset.sampleIntervalMs;

  if (!LOOPBACK_URL.test(opts.gatewayUrl)) {
    throw new Error('GATEWAY_URL must be an http://localhost or http://127.0.0.1 origin');
  }
  if (opts.prometheusUrl && !LOOPBACK_URL.test(opts.prometheusUrl)) {
    throw new Error('PROMETHEUS_URL must be an http://localhost or http://127.0.0.1 origin');
  }
  if (!Number.isFinite(opts.stepSeconds) || opts.stepSeconds < 5) {
    throw new Error('--step-seconds must be at least 5');
  }
  if (!Number.isFinite(opts.settlementP95LimitMs) || opts.settlementP95LimitMs <= 0) {
    throw new Error('--settlement-p95-limit-ms must be positive');
  }
  if (!Number.isFinite(opts.drainTimeoutSeconds) || opts.drainTimeoutSeconds < 10) {
    throw new Error('--drain-timeout-seconds must be at least 10');
  }
  if (!opts.steps.every((rate) => Number.isFinite(rate) && rate > 0 && rate <= 2000)) {
    throw new Error('--steps values must be positive numbers up to 2000');
  }
  return opts;
}

function stats(data) {
  if (!data || !data.length) return { count: 0, p50: null, p95: null, p99: null, max: null };
  const sorted = [...data].sort((a, b) => a - b);
  const percentile = (p) => Number(sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)].toFixed(2));
  return {
    count: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: percentile(1),
  };
}

function backlogGrowthLimit(targetRate) {
  // Allow up to half a second of traffic (minimum 5 payments) of noise over the second half of a step.
  return Math.max(5, Math.ceil(targetRate * 0.5));
}

function evaluateStep(step, settlementP95LimitMs) {
  const limit = backlogGrowthLimit(step.targetRate);
  const totalErrorsAndDrops = step.errors.total + step.dropped;
  const errorAndDropRate = step.offered > 0 ? totalErrorsAndDrops / step.offered : 1;
  const lateBacklogDelta = step.backlog.lateDelta;
  const backlogNotGrowing = lateBacklogDelta !== null && lateBacklogDelta <= limit;
  const latencyWithinLimit = step.settlementMs.p95 !== null && step.settlementMs.p95 <= settlementP95LimitMs;
  const errorsWithinLimit = errorAndDropRate <= MAX_ERROR_AND_DROP_RATE;
  const reasons = [];
  if (!errorsWithinLimit) {
    reasons.push(`error+drop rate ${(errorAndDropRate * 100).toFixed(2)}% > ${(MAX_ERROR_AND_DROP_RATE * 100).toFixed(0)}%`);
  }
  if (!latencyWithinLimit) {
    reasons.push(
      step.settlementMs.p95 === null
        ? 'no settled payments'
        : `settlement p95 ${step.settlementMs.p95} ms > ${settlementP95LimitMs} ms`,
    );
  }
  if (!backlogNotGrowing) {
    reasons.push(`late backlog grew by ${lateBacklogDelta} (limit ${limit})`);
  }
  return {
    sustained: errorsWithinLimit && latencyWithinLimit && backlogNotGrowing,
    reasons,
    errorAndDropRate: Number(errorAndDropRate.toFixed(4)),
    backlogGrowthLimit: limit,
    backlogNotGrowing,
    latencyWithinLimit,
    errorsWithinLimit,
  };
}

function summarizeBottleneck(step) {
  if (!step) return null;
  const candidates = [];
  for (const [stage, timing] of Object.entries(step.stagesMs || {})) {
    if (timing && timing.p95 !== null) candidates.push({ stage, p95Ms: timing.p95 });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.p95Ms - a.p95Ms);
  return candidates[0].stage;
}

function fmtMs(value) {
  return value === null || value === undefined ? 'n/a' : `${value}`;
}

function fmtCpuSummary(cpu) {
  if (!cpu || !Object.keys(cpu).length) return 'n/a';
  return Object.entries(cpu)
    .sort((a, b) => (b[1].cpuPct ?? 0) - (a[1].cpuPct ?? 0))
    .slice(0, 3)
    .map(([name, entry]) => `${name.replace(/^fintech-/, '')} ${entry.cpuPct.toFixed(1)}%`)
    .join(', ');
}

function fmtQueueSummary(queue) {
  if (!queue) return 'n/a';
  const parts = [];
  for (const [lane, data] of Object.entries(queue.maxOutbox || {})) {
    if (data.count > 0 || data.oldestDueSeconds > 0) {
      parts.push(`${lane}: ${data.count} (${data.oldestDueSeconds}s)`);
    }
  }
  return parts.length ? parts.join(', ') : '0 (0s)';
}

function formatMarkdown(report) {
  const lines = [];
  lines.push(`# Capacity test results (${report.mode} mode)`);
  lines.push('');
  lines.push(
    report.mode === 'smoke'
      ? '> Smoke check only (~1 min). These numbers verify the harness works and do **not** estimate maximum capacity.'
      : '> Stepped capacity run on a simulated provider with fallback fraud rules.',
  );
  lines.push('');
  lines.push(`- **Commit:** \`${report.gitSha || 'unknown'}\``);
  lines.push(`- **Timestamp (UTC):** ${report.startedAt}`);
  lines.push(`- **Step duration:** ${report.config.stepSeconds} s`);
  lines.push(
    `- **Sustained definition:** error + drop rate <= ${(MAX_ERROR_AND_DROP_RATE * 100).toFixed(0)}%, ` +
      `settlement p95 <= ${report.config.settlementP95LimitMs} ms, and open backlog growth over the second half ` +
      `of the step <= max(5, ceil(0.5 * target rate)).`,
  );
  lines.push(
    `- **Max sustained rate:** ${report.maxSustainedRate === null ? 'none' : `${report.maxSustainedRate} payments/s`}`,
  );
  if (report.firstUnsustainedRate !== null) {
    lines.push(
      `- **First unsustained rate:** ${report.firstUnsustainedRate} payments/s ` +
        `(${report.firstUnsustainedReasons.join('; ')})`,
    );
  }
  if (report.bottleneckStage) {
    lines.push(`- **Slowest stage at limit:** ${report.bottleneckStage}`);
  }
  lines.push(
    `- **Drain & reconcile:** ${report.reconciliation.settled}/${report.reconciliation.accepted} settled, ` +
      `${report.reconciliation.issues} reconciliation issue(s), ` +
      `integrity ${report.integrityPassed ? 'PASS' : 'FAIL'}.`,
  );
  lines.push('');
  lines.push(
    '| Target/s | Offered/s | Accepted/s | HTTP p50/p95/p99 (ms) | Settle p50/p95/p99 (ms) | Err | Drop | Late backlog Δ | Peak outbox (age) | Top CPU | Sustained |',
  );
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |');
  for (const s of report.steps) {
    lines.push(
      `| ${s.targetRate} | ${s.offeredRate} | ${s.acceptedRate} ` +
        `| ${fmtMs(s.httpMs.p50)}/${fmtMs(s.httpMs.p95)}/${fmtMs(s.httpMs.p99)} ` +
        `| ${fmtMs(s.settlementMs.p50)}/${fmtMs(s.settlementMs.p95)}/${fmtMs(s.settlementMs.p99)} ` +
        `| ${s.errors.total} | ${s.dropped} | ${s.backlog.lateDelta ?? 'n/a'} ` +
        `| ${fmtQueueSummary(s.queue)} | ${fmtCpuSummary(s.cpu)} | ${s.verdict.sustained ? 'yes' : 'no'} |`,
    );
  }
  lines.push('');
  lines.push('Stage timings (p95 ms):');
  lines.push('');
  lines.push('| Target/s | Fraud (pending→approved) | Provider (approved→completed) | Ledger (completed→settled) |');
  lines.push('| ---: | ---: | ---: | ---: |');
  for (const s of report.steps) {
    lines.push(
      `| ${s.targetRate} | ${fmtMs(s.stagesMs.fraud.p95)} | ${fmtMs(s.stagesMs.provider.p95)} | ${fmtMs(s.stagesMs.ledger.p95)} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function getGitSha() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function getComposeContainerNames(composeProject) {
  const args = composeProject
    ? ['ps', '--filter', `label=com.docker.compose.project=${composeProject}`, '--format', '{{.Names}}']
    : ['compose', 'ps', '--format', '{{.Name}}'];
  try {
    const out = execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return new Set(out.split(/\r?\n/).map((name) => name.trim()).filter(Boolean));
  } catch {
    return null;
  }
}

function sampleDockerStats(allowedNames) {
  return new Promise((resolve) => {
    const names = allowedNames && allowedNames.size ? [...allowedNames] : [];
    const args = names.length
      ? ['stats', '--no-stream', '--format', '{{json .}}', ...names]
      : ['stats', '--no-stream', '--format', '{{json .}}'];
    execFile(
      'docker',
      args,
      { timeout: 10000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const result = {};
        for (const line of stdout.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const row = JSON.parse(line);
            const name = row.Name || row.Container;
            if (!name) continue;
            if (allowedNames && allowedNames.size && !allowedNames.has(name)) continue;
            const cpuPct = parseFloat(String(row.CPUPerc || '').replace('%', ''));
            if (!Number.isFinite(cpuPct)) continue;
            result[name] = {
              cpuPct: Number(cpuPct.toFixed(2)),
              memUsage: row.MemUsage || null,
            };
          } catch {
            // Skip malformed line.
          }
        }
        resolve(Object.keys(result).length ? result : null);
      },
    );
  });
}

async function queryQueueState(pool, senderIds) {
  const [outboxRes, openRes] = await Promise.all([
    // Match operations.js: stream jobs remain status='pending' with a future
    // next_attempt_at for recovery after publication, so count only due jobs.
    pool.query(`
      SELECT
        CASE
          WHEN event_type IN ('charge', 'refund') THEN 'charge'
          ELSE event_type
        END AS lane,
        count(*)::int AS count,
        COALESCE(max(GREATEST(0, extract(epoch FROM (now() - next_attempt_at)))), 0)::float8 AS oldest_due_seconds
      FROM outbox_events
      WHERE status = 'pending' AND next_attempt_at <= now()
      GROUP BY 1
    `),
    pool.query(
      `
      SELECT status, count(*)::int AS count
      FROM ledger_entries
      WHERE type = 'payment'
        AND sender_id = ANY($1::uuid[])
        AND status IN ('pending', 'approved', 'processing', 'completed')
      GROUP BY status
      `,
      [senderIds],
    ),
  ]);

  const outbox = {
    fraud_check: { count: 0, oldestDueSeconds: 0 },
    charge: { count: 0, oldestDueSeconds: 0 },
    settlement: { count: 0, oldestDueSeconds: 0 },
  };
  for (const row of outboxRes.rows) {
    outbox[row.lane] = {
      count: row.count,
      oldestDueSeconds: Number(row.oldest_due_seconds.toFixed(2)),
    };
  }
  const openByStatus = { pending: 0, approved: 0, processing: 0, completed: 0 };
  let openTotal = 0;
  for (const row of openRes.rows) {
    openByStatus[row.status] = row.count;
    openTotal += row.count;
  }
  return { outbox, openByStatus, openTotal };
}

async function seedActors(pool, senderCount, totalPlannedPayments) {
  const senders = Array.from({ length: senderCount }, () => randomUUID());
  const recipients = senders.map(() => randomUUID());
  const users = [...senders, ...recipients];
  // Generous per-sender funding (each sender stays well below the default $10,000/hr limit).
  const perSenderPayments = Math.ceil(totalPlannedPayments / senderCount) + 50;
  const funding = Number(((perSenderPayments * AMOUNT_CENTS) / 100).toFixed(2));
  assert.ok(funding < 9000, `Per-sender funding $${funding} too close to default $10,000 hourly send limit; increase senderCount`);

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(
      `INSERT INTO users(id, email, password_hash)
       SELECT id, id::text || '@capacity.test', 'unused' FROM unnest($1::uuid[]) id`,
      [users],
    );
    await db.query(
      `INSERT INTO wallets(user_id, balance)
       SELECT id, CASE WHEN id = ANY($2::uuid[]) THEN $3::numeric ELSE 0 END
       FROM unnest($1::uuid[]) id`,
      [users, senders, funding],
    );
    await db.query(
      `INSERT INTO ledger_entries(payment_id, recipient_id, amount, type, status)
       SELECT gen_random_uuid(), id, $2::numeric, 'topup', 'completed' FROM unnest($1::uuid[]) id`,
      [senders, funding],
    );
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
  return { senders, recipients, funding };
}

async function runStep(opts, pool, actors, targetRate) {
  const { senders, recipients } = actors;
  const tokens = actors.tokens;
  const totalSlots = Math.max(1, Math.round(targetRate * opts.stepSeconds));
  const intervalMs = 1000 / targetRate;
  const maxInFlight = Math.max(60, Math.ceil(targetRate * 2));

  const httpLatencies = [];
  const accepted = new Map();
  const errors = { total: 0, http4xx: 0, http5xx: 0, timeout: 0, network: 0 };
  let offered = 0;
  let sent = 0;
  let dropped = 0;
  let inFlight = 0;
  const activeRequests = new Set();

  const maxOutbox = {
    fraud_check: { count: 0, oldestDueSeconds: 0 },
    charge: { count: 0, oldestDueSeconds: 0 },
    settlement: { count: 0, oldestDueSeconds: 0 },
  };
  const samples = [];
  const cpuSamples = [];

  const startQueue = await queryQueueState(pool, senders);
  const startTime = performance.now();
  let midOpen = null;
  let sampling = true;

  const sampler = (async () => {
    while (sampling) {
      await sleep(opts.sampleIntervalMs);
      if (!sampling) break;
      const elapsedSec = (performance.now() - startTime) / 1000;
      const [queueState, dockerRow] = await Promise.all([
        queryQueueState(pool, senders).catch(() => null),
        opts.dockerStats ? sampleDockerStats(opts._allowedContainers) : Promise.resolve(null),
      ]);
      if (queueState) {
        samples.push({ t: Number(elapsedSec.toFixed(2)), openTotal: queueState.openTotal });
        if (midOpen === null && elapsedSec >= opts.stepSeconds / 2) {
          midOpen = queueState.openTotal;
        }
        for (const [lane, data] of Object.entries(queueState.outbox)) {
          if (data.count > maxOutbox[lane].count) maxOutbox[lane].count = data.count;
          if (data.oldestDueSeconds > maxOutbox[lane].oldestDueSeconds) {
            maxOutbox[lane].oldestDueSeconds = data.oldestDueSeconds;
          }
        }
      }
      if (dockerRow) cpuSamples.push(dockerRow);
    }
  })();

  const sendOne = async (slotIndex) => {
    const actorIdx = slotIndex % senders.length;
    const sender = senders[actorIdx];
    const recipientId = recipients[actorIdx];
    const key = `cap-${randomUUID()}`;
    const before = performance.now();
    try {
      const res = await fetch(`${opts.gatewayUrl}/api/v1/payments`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokens[actorIdx]}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({ recipientId, amount: AMOUNT_STR }),
        signal: AbortSignal.timeout(opts.requestTimeoutMs),
      });
      const elapsed = performance.now() - before;
      if (res.status === 201) {
        const body = await res.json();
        const paymentId = body?.payment?.id;
        if (!paymentId || accepted.has(paymentId)) {
          errors.total += 1;
          errors.http5xx += 1;
          return;
        }
        httpLatencies.push(elapsed);
        accepted.set(paymentId, { sender, recipientId });
      } else {
        await res.text().catch(() => '');
        errors.total += 1;
        if (res.status >= 500) errors.http5xx += 1;
        else errors.http4xx += 1;
      }
    } catch (err) {
      errors.total += 1;
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) errors.timeout += 1;
      else errors.network += 1;
    } finally {
      inFlight -= 1;
    }
  };

  for (let i = 0; i < totalSlots; i += 1) {
    const due = startTime + i * intervalMs;
    const waitMs = due - performance.now();
    if (waitMs > 0) await sleep(waitMs);
    offered += 1;
    if (inFlight >= maxInFlight) {
      dropped += 1;
      continue;
    }
    sent += 1;
    inFlight += 1;
    const promise = sendOne(i);
    activeRequests.add(promise);
    promise.finally(() => activeRequests.delete(promise));
  }

  // Record end-of-step queue depth right when issuance stops, before waiting for late HTTP replies.
  const endQueue = await queryQueueState(pool, senders);
  const stepElapsedSeconds = (performance.now() - startTime) / 1000;
  sampling = false;
  await Promise.allSettled([...activeRequests, sampler]);

  for (const [lane, data] of Object.entries(endQueue.outbox)) {
    if (data.count > maxOutbox[lane].count) maxOutbox[lane].count = data.count;
    if (data.oldestDueSeconds > maxOutbox[lane].oldestDueSeconds) {
      maxOutbox[lane].oldestDueSeconds = data.oldestDueSeconds;
    }
  }

  const cpu = aggregateCpu(cpuSamples);
  const effectiveMidOpen = midOpen ?? startQueue.openTotal;
  const lateDelta = endQueue.openTotal - effectiveMidOpen;
  const totalDelta = endQueue.openTotal - startQueue.openTotal;
  const halfDuration = Math.max(1, stepElapsedSeconds / 2);

  return {
    targetRate,
    offered,
    sent,
    acceptedCount: accepted.size,
    dropped,
    errors,
    elapsedSeconds: Number(stepElapsedSeconds.toFixed(2)),
    offeredRate: Number((offered / stepElapsedSeconds).toFixed(2)),
    sentRate: Number((sent / stepElapsedSeconds).toFixed(2)),
    acceptedRate: Number((accepted.size / stepElapsedSeconds).toFixed(2)),
    httpMs: stats(httpLatencies),
    backlog: {
      startOpen: startQueue.openTotal,
      midOpen: effectiveMidOpen,
      endOpen: endQueue.openTotal,
      endByStatus: endQueue.openByStatus,
      totalDelta,
      lateDelta,
      lateGrowthPerSec: Number((lateDelta / halfDuration).toFixed(2)),
    },
    queue: { maxOutbox, endOutbox: endQueue.outbox, samples },
    cpu,
    _acceptedMap: accepted,
  };
}

function aggregateCpu(cpuSamples) {
  if (!cpuSamples.length) return null;
  const totals = new Map();
  for (const sample of cpuSamples) {
    for (const [name, entry] of Object.entries(sample)) {
      const prev = totals.get(name) || { sum: 0, max: 0, count: 0, memUsage: entry.memUsage };
      prev.sum += entry.cpuPct;
      if (entry.cpuPct > prev.max) prev.max = entry.cpuPct;
      prev.count += 1;
      prev.memUsage = entry.memUsage;
      totals.set(name, prev);
    }
  }
  const out = {};
  for (const [name, agg] of totals.entries()) {
    out[name] = {
      cpuPct: Number((agg.sum / agg.count).toFixed(2)),
      maxCpuPct: Number(agg.max.toFixed(2)),
      memUsage: agg.memUsage,
    };
  }
  return out;
}

async function fetchPrometheusSnapshot(prometheusUrl) {
  if (!prometheusUrl) return null;
  try {
    const res = await fetch(
      `${prometheusUrl}/api/v1/query?query=${encodeURIComponent('ai_fraud_stage_seconds_sum / ai_fraud_stage_seconds_count')}`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) return null;
    const body = await res.json();
    const rows = body?.data?.result || [];
    const out = {};
    for (const row of rows) {
      const stage = row.metric?.stage;
      const val = Number(row.value?.[1]);
      if (stage && Number.isFinite(val)) out[stage] = Number((val * 1000).toFixed(2));
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

async function drainPayments(pool, paymentIds, timeoutSeconds) {
  const deadline = performance.now() + timeoutSeconds * 1000;
  while (true) {
    const { rows } = await pool.query(
      `SELECT status, count(*)::int AS n
       FROM ledger_entries
       WHERE type = 'payment' AND payment_id = ANY($1::uuid[])
       GROUP BY status`,
      [paymentIds],
    );
    const open = rows.filter((row) => ['pending', 'approved', 'processing', 'completed'].includes(row.status));
    if (open.length === 0) return rows;
    if (performance.now() >= deadline) {
      throw new Error(`Drain timed out after ${timeoutSeconds}s: ${JSON.stringify(rows)}`);
    }
    await sleep(500);
  }
}

async function loadTimingsForIds(pool, ids) {
  if (!ids.length) {
    return {
      settlementMs: stats([]),
      stagesMs: { fraud: stats([]), provider: stats([]), ledger: stats([]) },
    };
  }
  const { rows } = await pool.query(
    `SELECT
      1000 * extract(epoch FROM (approved.recorded_at - started.recorded_at))::float8 AS fraud,
      1000 * extract(epoch FROM (charged.recorded_at - approved.recorded_at))::float8 AS provider,
      1000 * extract(epoch FROM (posted.recorded_at - charged.recorded_at))::float8 AS ledger,
      1000 * extract(epoch FROM (posted.recorded_at - started.recorded_at))::float8 AS total
     FROM settlements s
     JOIN payment_events started ON s.payment_id = started.payment_id AND started.status = 'pending'
     JOIN payment_events approved ON s.payment_id = approved.payment_id AND approved.status = 'approved'
     JOIN payment_events charged ON s.payment_id = charged.payment_id AND charged.status = 'completed'
     JOIN payment_events posted ON s.payment_id = posted.payment_id AND posted.status = 'settled'
     WHERE s.payment_id = ANY($1::uuid[])`,
    [ids],
  );
  return {
    settlementMs: stats(rows.map((r) => r.total)),
    stagesMs: {
      fraud: stats(rows.map((r) => r.fraud)),
      provider: stats(rows.map((r) => r.provider)),
      ledger: stats(rows.map((r) => r.ledger)),
    },
  };
}

async function verifySettlementsAndBalances(pool, actors, allAccepted, reconcile) {
  const ids = [...allAccepted.keys()];
  const { rows: settlementRows } = await pool.query(
    `SELECT payment_id, sender_id, recipient_id, amount, currency
     FROM settlements
     WHERE payment_id = ANY($1::uuid[])`,
    [ids],
  );
  const seen = new Set();
  const duplicates = [];
  const mismatches = [];
  const sentBySender = new Map();
  const receivedByRecipient = new Map();

  for (const row of settlementRows) {
    if (seen.has(row.payment_id)) {
      duplicates.push(row.payment_id);
      continue;
    }
    seen.add(row.payment_id);
    const expected = allAccepted.get(row.payment_id);
    if (
      !expected ||
      row.sender_id !== expected.sender ||
      row.recipient_id !== expected.recipientId ||
      row.amount !== AMOUNT_STR ||
      row.currency !== 'USD'
    ) {
      mismatches.push(row.payment_id);
      continue;
    }
    sentBySender.set(row.sender_id, (sentBySender.get(row.sender_id) || 0) + AMOUNT_CENTS);
    receivedByRecipient.set(row.recipient_id, (receivedByRecipient.get(row.recipient_id) || 0) + AMOUNT_CENTS);
  }

  const unsettled = ids.filter((id) => !seen.has(id));
  const users = [...actors.senders, ...actors.recipients];
  const { rows: walletRows } = await pool.query(
    'SELECT user_id, balance FROM wallets WHERE user_id = ANY($1::uuid[])',
    [users],
  );
  const balanceMismatches = [];
  const fundingCents = Math.round(actors.funding * 100);
  for (const row of walletRows) {
    const expectedCents = actors.senders.includes(row.user_id)
      ? fundingCents - (sentBySender.get(row.user_id) || 0)
      : receivedByRecipient.get(row.user_id) || 0;
    const expectedStr = (expectedCents / 100).toFixed(2);
    if (row.balance !== expectedStr) {
      balanceMismatches.push({ userId: row.user_id, actual: row.balance, expected: expectedStr });
    }
  }

  const issues = await reconcile(pool);
  return {
    accepted: ids.length,
    settled: seen.size,
    unsettledCount: unsettled.length,
    duplicateCount: duplicates.length,
    mismatchCount: mismatches.length,
    balanceMismatchCount: balanceMismatches.length,
    issues: issues.length,
    issueDetails: issues.slice(0, 10),
  };
}

async function run() {
  const { Pool, jwt, reconcile } = loadRuntimeDeps();
  const opts = parseArgs();
  if (opts.dockerStats) {
    opts._allowedContainers = getComposeContainerNames(opts.composeProject);
  }
  if (!process.env.DATABASE_URL) {
    throw new Error('Set DATABASE_URL to the disposable database backing the gateway');
  }
  const jwtSecret = process.env.JWT_SECRET || 'dev-jwt-secret-change-me';

  const healthRes = await fetch(`${opts.gatewayUrl}/health`, { signal: AbortSignal.timeout(10000) });
  if (!healthRes.ok) throw new Error(`Gateway /health returned HTTP ${healthRes.status}`);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok', `Gateway status is ${health.status}, expected ok`);
  assert.equal(health.provider, 'simulated', `Gateway provider is ${health.provider}, expected simulated`);

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  try {
    const maxRate = Math.max(...opts.steps);
    const totalPlanned = opts.steps.reduce((sum, rate) => sum + Math.round(rate * opts.stepSeconds), 0);
    const senderCount = Math.max(16, Math.min(256, Math.ceil(maxRate / 2)));
    const actors = await seedActors(pool, senderCount, totalPlanned);
    actors.tokens = actors.senders.map((id) => jwt.sign({ id }, jwtSecret, { expiresIn: '2h' }));

    const startedAt = new Date().toISOString();
    const rawSteps = [];
    const allAccepted = new Map();

    for (const rate of opts.steps) {
      console.error(`Running step ${rate} payments/s for ${opts.stepSeconds}s...`);
      const step = await runStep(opts, pool, actors, rate);
      for (const [id, info] of step._acceptedMap.entries()) {
        allAccepted.set(id, info);
      }
      rawSteps.push(step);
      const errorRate = step.offered > 0 ? (step.errors.total + step.dropped) / step.offered : 0;
      if (errorRate >= SAFETY_ERROR_RATE || step.backlog.endOpen >= SAFETY_OPEN_CAP) {
        console.error(
          `Stopping ramp early after ${rate}/s (error+drop ${(errorRate * 100).toFixed(1)}%, open ${step.backlog.endOpen}).`,
        );
        break;
      }
      if (opts.pauseBetweenStepsMs > 0) await sleep(opts.pauseBetweenStepsMs);
    }

    const drainStart = performance.now();
    const allIds = [...allAccepted.keys()];
    if (allIds.length) {
      console.error(`Draining ${allIds.length} accepted payments...`);
      await drainPayments(pool, allIds, opts.drainTimeoutSeconds);
    }
    const drainSeconds = Number(((performance.now() - drainStart) / 1000).toFixed(2));

    const steps = [];
    for (const raw of rawSteps) {
      const stepIds = [...raw._acceptedMap.keys()];
      const timings = await loadTimingsForIds(pool, stepIds);
      const step = {
        targetRate: raw.targetRate,
        offered: raw.offered,
        sent: raw.sent,
        accepted: raw.acceptedCount,
        dropped: raw.dropped,
        errors: raw.errors,
        elapsedSeconds: raw.elapsedSeconds,
        offeredRate: raw.offeredRate,
        sentRate: raw.sentRate,
        acceptedRate: raw.acceptedRate,
        httpMs: raw.httpMs,
        settlementMs: timings.settlementMs,
        stagesMs: timings.stagesMs,
        backlog: raw.backlog,
        queue: raw.queue,
        cpu: raw.cpu,
      };
      step.verdict = evaluateStep(step, opts.settlementP95LimitMs);
      steps.push(step);
    }

    const reconciliation = await verifySettlementsAndBalances(pool, actors, allAccepted, reconcile);
    const fraudStageMeanMs = await fetchPrometheusSnapshot(opts.prometheusUrl);

    let maxSustainedRate = null;
    let firstUnsustainedStep = null;
    for (const step of steps) {
      if (step.verdict.sustained && !firstUnsustainedStep) {
        maxSustainedRate = step.targetRate;
      } else if (!step.verdict.sustained && !firstUnsustainedStep) {
        firstUnsustainedStep = step;
      }
    }

    const integrityPassed =
      reconciliation.unsettledCount === 0 &&
      reconciliation.duplicateCount === 0 &&
      reconciliation.mismatchCount === 0 &&
      reconciliation.balanceMismatchCount === 0 &&
      reconciliation.issues === 0;

    const report = {
      mode: opts.mode,
      gitSha: getGitSha(),
      startedAt,
      config: {
        steps: opts.steps,
        stepSeconds: opts.stepSeconds,
        senderCount,
        amount: AMOUNT_STR,
        settlementP95LimitMs: opts.settlementP95LimitMs,
        maxErrorAndDropRate: MAX_ERROR_AND_DROP_RATE,
        drainTimeoutSeconds: opts.drainTimeoutSeconds,
        dockerStats: opts.dockerStats,
      },
      drainSeconds,
      maxSustainedRate,
      firstUnsustainedRate: firstUnsustainedStep ? firstUnsustainedStep.targetRate : null,
      firstUnsustainedReasons: firstUnsustainedStep ? firstUnsustainedStep.verdict.reasons : [],
      bottleneckStage: summarizeBottleneck(firstUnsustainedStep || steps[steps.length - 1]),
      fraudStageMeanMs,
      steps,
      reconciliation,
      integrityPassed,
    };

    const markdown = formatMarkdown(report);
    if (opts.outputJson) {
      fs.mkdirSync(path.dirname(path.resolve(opts.outputJson)), { recursive: true });
      fs.writeFileSync(opts.outputJson, `${JSON.stringify(report, null, 2)}\n`);
    }
    if (opts.outputMd) {
      fs.mkdirSync(path.dirname(path.resolve(opts.outputMd)), { recursive: true });
      fs.writeFileSync(opts.outputMd, markdown);
    }
    process.stdout.write(markdown);

    if (!integrityPassed) {
      console.error('Integrity check failed:', JSON.stringify(reconciliation));
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  run().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  stats,
  backlogGrowthLimit,
  evaluateStep,
  summarizeBottleneck,
  formatMarkdown,
};
