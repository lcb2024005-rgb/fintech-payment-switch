#!/usr/bin/env bash
# Destructive checks run exclusively in this workflow's new, isolated cluster.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${SWITCH_NAMESPACE:-} == payments-drill ]]
[[ $(kubectl config current-context) == k3d-payment-drill ]]
k() { kubectl -n "$SWITCH_NAMESPACE" "$@"; }
primary() { k get cluster.postgresql.cnpg.io switch-db -o jsonpath='{.status.currentPrimary}'; }
load() { k exec -i pod/load-driver -- node - "$1" 64 128 < tests/load/cluster.cjs; }
k create -f tests/load/driver.yaml
k wait pod/load-driver --for=condition=Ready --timeout=90s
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
load load > "$RUNNER_TEMP/results.json" &
load_pid=$!
peak=0
replaced=false
while kill -0 "$load_pid" 2>/dev/null; do
  ready=$(k get deployment/gateway -o jsonpath='{.status.readyReplicas}')
  if [[ ${ready:-0} -gt $peak ]]; then peak=$ready; fi
  if [[ $replaced == false && $peak -gt 2 ]]; then
    publisher=$(k get pods -l app=stream-publisher -o jsonpath='{.items[0].metadata.name}')
    k delete pod "$publisher" --wait=false
    replaced=true
  fi
  sleep 5
done
wait "$load_pid"
# Collect after drain and before the post-promotion transfer. Leave raw metrics off the artifact.
pods=$(k get pods -l app=ai-engine -o name)
snapshots=()
for pod in $pods; do
  file="$RUNNER_TEMP/${pod#pod/}.prom"
  k exec "$pod" -- python3.11 -c 'from urllib.request import urlopen
print(urlopen("http://127.0.0.1:8000/metrics", timeout=5).read().decode())' > "$file"
  snapshots+=("$file")
done
[[ ${#snapshots[@]} -eq 2 ]]
node tests/load/fraud.cjs "$RUNNER_TEMP/results.json" "${snapshots[@]}"
k get hpa
echo "Peak ready gateways: $peak"
[[ $peak -gt 2 && $replaced == true ]]
k rollout status deployment/stream-publisher --timeout=120s
digest=$(node -p 'require(process.env.RUNNER_TEMP+"/results.json").digest')
[[ $digest =~ ^[0-9a-f]{64}$ ]]
# Require one exact replay before deleting the primary. The probe has its own deadline.
probe_log="$RUNNER_TEMP/promotion.log"
k exec -i pod/load-driver -- node - promotion < tests/load/promotion.cjs > "$probe_log" &
probe_pid=$!
for i in {1..30}; do
  if [[ -s $probe_log ]] && grep -qx READY "$probe_log"; then break; fi
  kill -0 "$probe_pid" 2>/dev/null || break
  sleep 1
done
grep -qx READY "$probe_log"
# Verify an acknowledged write set through a primary replacement and a fresh connection.
start=$(date +%s)
k delete pod "$initial" --wait=false
for i in {1..90}; do
  next=$(primary)
  if [[ $next =~ ^switch-db-[0-9]+$ && $initial != "$next" ]]; then break; fi
  sleep 2
done
[[ $next =~ ^switch-db-[0-9]+$ && $initial != "$next" ]]
elapsed=$(($(date +%s)-start))
echo "Primary changed from $initial to $next after ${elapsed}s"
k exec pod/load-driver -- touch /tmp/drill-primary-changed
wait "$probe_pid"
k wait cluster.postgresql.cnpg.io/switch-db --for=condition=Ready --timeout=300s
k rollout status deployment/gateway --timeout=120s
[[ $(load verify) == "$digest" ]]
echo "All receipts and reconciliation verified after promotion."
# Exercise a fresh authenticated write through the service after failover.
k exec -i pod/load-driver -- node - <<'NODE'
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

# Publish only after receipt verification and the post-promotion write succeed.
node tests/load/report.cjs "$RUNNER_TEMP/results.json" "$peak" "$elapsed" "$probe_log" >> "$GITHUB_STEP_SUMMARY"
cat "$RUNNER_TEMP/results.json"
