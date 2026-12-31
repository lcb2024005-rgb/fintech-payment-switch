#!/usr/bin/env bash
# Destructive checks run exclusively in this workflow's new, isolated cluster.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${SWITCH_NAMESPACE:-} == payments-drill ]]
[[ $(kubectl config current-context) == k3d-payment-drill ]]
k() { kubectl -n "$SWITCH_NAMESPACE" "$@"; }
primary() { k get cluster.postgresql.cnpg.io switch-db -o jsonpath='{.status.currentPrimary}'; }
load() { k exec -i deployment/gateway -- env SWITCH_DISPOSABLE_DRILL=yes node - "$1" 32 64 < tests/load/cluster.cjs; }
# A ready service and metrics API are independent. Require HPA to see real CPU data.
for app in gateway charge-worker; do
  k wait hpa/"$app" --for=condition=ScalingActive --timeout=180s
  k rollout status deployment/"$app" --timeout=120s
  [[ $(k get deployment "$app" -o jsonpath='{.status.readyReplicas}') -ge 2 ]]
done
k get hpa
initial=$(primary)
[[ $initial =~ ^switch-db-[0-9]+$ ]]
ready=$(k exec "$initial" -c postgres -- psql -XAt -d payments -c "SELECT count(*) FROM pg_stat_replication WHERE state='streaming' AND sync_state IN ('sync','quorum')")
[[ $ready -ge 1 ]]
echo "Streaming synchronous candidates: $ready"
load load | tee "$RUNNER_TEMP/results.json"
k get hpa
digest=$(node -p 'require(process.env.RUNNER_TEMP+"/results.json").digest')
[[ $digest =~ ^[0-9a-f]{64}$ ]]
# Verify an acknowledged write set through a primary replacement and a fresh connection.
start=$(date +%s)
k delete pod "$initial" --wait=false
for i in {1..90}; do
  next=$(primary)
  if [[ $next =~ ^switch-db-[0-9]+$ && $initial != "$next" ]]; then break; fi
  sleep 2
done
[[ $next =~ ^switch-db-[0-9]+$ && $initial != "$next" ]]
echo "Primary changed from $initial to $next after $(($(date +%s)-start))s"
k wait cluster.postgresql.cnpg.io/switch-db --for=condition=Ready --timeout=300s
k rollout status deployment/gateway --timeout=120s
[[ $(load verify) == "$digest" ]]
echo "All receipts and reconciliation verified after promotion."
# Exercise a fresh authenticated write through the service after failover.
k exec -i deployment/gateway -- node - <<'NODE'
const {Client} = require('pg');
const jwt = require('jsonwebtoken');
const {randomUUID} = require('node:crypto');
const assert = require('node:assert/strict');
const {reconcile} = require('./src/services/reconcile');
const client = new Client({connectionString:process.env.DATABASE_URL});
(async()=>{
  await client.connect();
  const {rows:[pair]} = await client.query('SELECT sender_id,recipient_id FROM settlements LIMIT 1');
  const key = randomUUID();
  const token = jwt.sign({id:pair.recipient_id},process.env.JWT_SECRET,{expiresIn:'2m'});
  const post = async () => {
    const res = await fetch('http://gateway:3000/api/v1/payments',{method:'POST',headers:{
      Authorization:'Bearer '+token,'Content-Type':'application/json','Idempotency-Key':key},
      body:JSON.stringify({recipientId:pair.sender_id,amount:'0.50'}),signal:AbortSignal.timeout(15000)});
    assert.equal(res.status,201);
    return (await res.json()).payment.id;
  };
  const id = await post();
  assert.equal(await post(),id);
  for (let i=0;i<120;i++) {
    if ((await client.query('SELECT 1 FROM settlements WHERE payment_id=$1',[id])).rowCount===1) {
      assert.equal((await reconcile(client)).length,0);
      console.log('Post-failover write and replay settled once and reconciled.');
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  throw Error('New payment did not settle after failover');
})().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>client.end());
NODE
