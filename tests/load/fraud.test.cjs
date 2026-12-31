const {test} = require('node:test');
const assert = require('node:assert/strict');
const {aggregate} = require('./fraud.cjs');

function scrape(n, seconds, skipped=0) {
  const lines = ['# HELP ignored', 'ai_scoring_duration_seconds_count 999',
    'ai_fraud_timing_skipped_total '+skipped];
  for (const stage of ['publication','queue','lookup','scoring','commit']) {
    const samples = ['publication','queue'].includes(stage) ? n-skipped : n;
    if (!samples) continue; // Labels appear only on the first observation.
    lines.push('ai_fraud_stage_seconds_count{stage="'+stage+'"} '+samples+'.0',
      'ai_fraud_stage_seconds_sum{stage="'+stage+'"} '+(samples*seconds).toExponential());
  }
  return lines.join('\n');
}

test('use aggregate sums and counts across pods, including a pod with no decisions', () => {
  const result = aggregate([scrape(3,2,2),scrape(1,4),scrape(0,0)],4);
  assert.deepEqual(result.queue,{samples:2,meanMs:3000});
  assert.deepEqual(result.publication,result.queue);
  assert.deepEqual(result.lookup,{samples:4,meanMs:2500});
  assert.deepEqual(result.scoring,result.lookup);
  assert.deepEqual(result.commit,result.lookup);
  assert.equal(result.skipped,2);
});

test('no ordered wall clocks means unknown instead of zero latency', () => {
  const result = aggregate([scrape(3,0.01,3)],3);
  assert.deepEqual(result.queue,{samples:0,meanMs:null});
  assert.deepEqual(result.commit,{samples:3,meanMs:10});
});

test('refuse incomplete metric coverage, duplicate samples and invalid durations', () => {
  const valid = scrape(1,0.5);
  assert.throws(()=>aggregate([valid],2));
  assert.throws(()=>aggregate([valid+'\n'+valid],2));
  assert.throws(()=>aggregate([valid.replace('5e-1','NaN')],1));
  assert.throws(()=>aggregate([scrape(1,-1)],1));
  assert.throws(()=>aggregate([valid.replace('stage="lookup"', 'stage="missing"')],1));
  assert.throws(()=>aggregate([valid,''],1));
});
