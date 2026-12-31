// Aggregate the final Prometheus snapshots from the fresh, single-process fraud pods.
const assert = require('node:assert/strict');
const fs = require('node:fs');

function aggregate(scrapes, settled) {
  const stages = ['publication','queue','lookup','scoring','commit'];
  const snapshots = scrapes.map(text=>{
    const values = new Map();
    for (const line of text.split(/\r?\n/)) {
      const [name,value] = line.split(/\s+/,2);
      if (name!=='ai_fraud_timing_skipped_total' && !/^ai_fraud_stage_seconds_(sum|count)\{/.test(name)) continue;
      assert.ok(!values.has(name),'Duplicate fraud measurement');
      assert.ok(value && Number.isFinite(+value) && +value>=0,'Invalid fraud measurement');
      values.set(name,+value);
    }
    assert.ok(values.has('ai_fraud_timing_skipped_total'),'Missing fraud snapshot');
    return values;
  });
  const sum = key => snapshots.reduce((total,pod)=>total+(pod.get(key)??0),0);
  const skipped = sum('ai_fraud_timing_skipped_total');
  assert.ok(Number.isSafeInteger(skipped) && skipped<=settled);
  const result = {skipped};
  for (const stage of stages) {
    const key = suffix => 'ai_fraud_stage_seconds_'+suffix+'{stage="'+stage+'"}';
    for (const pod of snapshots) {
      assert.equal(pod.has(key('count')),pod.has(key('sum')),'Incomplete '+stage+' measurement');
    }
    const samples = sum(key('count'));
    const expected = ['publication','queue'].includes(stage) ? settled-skipped : settled;
    assert.equal(samples,expected,'Unexpected sample count for '+stage);
    result[stage] = {samples,meanMs:samples ? +(sum(key('sum'))*1000/samples).toFixed(3) : null};
  }
  return result;
}

if (require.main===module) {
  const [path,...inputs] = process.argv.slice(2);
  const results = JSON.parse(fs.readFileSync(path,'utf8'));
  results.fraudTiming = aggregate(inputs.map(file=>fs.readFileSync(file,'utf8')),results.settled);
  fs.writeFileSync(path,JSON.stringify(results)+'\n');
}
module.exports = {aggregate};
