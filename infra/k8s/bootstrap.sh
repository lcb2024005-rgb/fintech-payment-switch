#!/usr/bin/env bash
# One-time bootstrap for an empty namespace with CloudNativePG installed.
set -euo pipefail
: "${SWITCH_NAMESPACE:?Choose a new namespace}"
kubectl create namespace "$SWITCH_NAMESPACE"
k() { kubectl -n "$SWITCH_NAMESPACE" "$@"; }
# Generate credentials locally without exposing their values to process arguments.
node -e 'for (const name of ["jwt","cache"]) console.log(name+"="+require("node:crypto").randomBytes(48).toString("hex"))' |
  k create secret generic switch-runtime --from-env-file=/dev/stdin
k create configmap bootstrap-sql --from-file=scripts/init.sql \
  --from-file=scripts/migrations/003_operations.sql --from-file=scripts/migrations/004_recovery.sql \
  --from-file=scripts/migrations/005_chargebacks.sql
k apply -f infra/k8s/database.yaml
k wait cluster.postgresql.cnpg.io/switch-db --for=condition=Ready --timeout=480s
k apply -f infra/k8s/migrate.yaml
k wait job/bootstrap-switch-v4 --for=condition=complete --timeout=190s
node infra/k8s/render.cjs | k apply -f -
for app in switch-cache gateway charge-worker stream-publisher ledger-service ai-engine; do
  kind=deployment
  if [[ $app == switch-cache ]]; then kind=statefulset; fi
  k rollout status "$kind/$app" --timeout=240s
done
