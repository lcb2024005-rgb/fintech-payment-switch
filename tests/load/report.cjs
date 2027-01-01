// Render the checked workload for the GitHub Actions run summary.
const fs = require('node:fs');
const {readStats} = require('./promotion.cjs');
const [path, peak, seconds, probeLog] = process.argv.slice(2);
const result = JSON.parse(fs.readFileSync(path,'utf8'));
const replay = readStats(fs.readFileSync(probeLog,'utf8'));
result.promotionReplay = replay;
fs.writeFileSync(path,JSON.stringify(result)+'\n');
const {clients,perClient,settled,retries,issues,acceptanceMs,stagesMs,settlementMs} = result;
console.log('## Kubernetes recovery drill');
console.log();
console.log(`${clients} concurrent clients sent ${perClient} distinct simulated USD transfers each. `+
  `${settled} settled, ${retries} retries returned the original ID and reconciliation found ${issues} issues.`);
console.log();
console.log(`The gateway accepted ${result.acceptedPerSecond} payments/s over ${result.acceptanceSeconds} s. `+
  `All payments settled within ${result.throughSettlementSeconds} s of starting the burst.`);
console.log();
console.log('| Interval in milliseconds | p50 | p95 | p99 |');
console.log('| --- | ---: | ---: | ---: |');
for (const [label,stats] of [
  ['HTTP acceptance',acceptanceMs],['Pending to approved',stagesMs.fraud],
  ['Approved to completed',stagesMs.provider],['Completed to settled',stagesMs.ledger],
  ['Pending to settled',settlementMs],
]) console.log(`| ${label} | ${stats.p50} | ${stats.p95} | ${stats.p99} |`);
if (result.fraudTiming) {
  const timings = result.fraudTiming;
  console.log();
  console.log('| Fraud interval | Decisions timed | Mean (ms) |');
  console.log('| --- | ---: | ---: |');
  for (const [label,stat] of [
    ['Created to Redis publication',timings.publication],['Redis publication to handling',timings.queue],
    ['Database lookup',timings.lookup],['Scoring',timings.scoring],['Decision and commit',timings.commit],
  ]) console.log(`| ${label} | ${stat.samples} | ${stat.meanMs ?? 'Unavailable'} |`);
  console.log();
  console.log(`Wall clocks estimate the first two intervals. Excluded ${timings.skipped} decisions with missing or unordered timestamps.`);
}
console.log();
console.log(`Peak ready gateways reached ${Number(peak)}. A stream publisher was replaced. `+
  `After the burst, a different PostgreSQL primary was observed after ${Number(seconds)} s. `+
  'Receipts still matched and a new write settled once after replay.');
console.log();
console.log(`During primary replacement, ${replay.matched} of ${replay.attempts} attempts returned the exact original response. `+
  `There were ${replay.serverErrors} HTTP 5xx responses, ${replay.timeouts} timeouts and ${replay.networkErrors} network errors. `+
  `The longest gap between successful replies was ${replay.maxSuccessGapMs} ms. `+
  `Of the 5xx replies, ${replay.databaseUnavailable} indicated a database outage with a one-second retry delay. `+
  `The client otherwise waited ${replay.intervalMs} ms between attempts and used a ${replay.requestTimeoutMs} ms timeout. `+
  `It verified ${replay.consecutiveAfterPromotion} consecutive matches after observing the new primary.`);
console.log();
console.log('The three k3d nodes share one runner. Timings include queue delays. '+
  'The sampled gap includes retry delays and does not measure exact downtime. See the JSON artifact for the receipt digest.');
