# Kubernetes payment sandbox

This deployment runs the full simulated backend. The gateway serves the wallet and API. Separate processes score transfers, collect provider outcomes, publish jobs and post balances. The [verification report](verification/cluster.md) records the measured results and their limits.

## Architecture

```mermaid
flowchart LR
  UI["Wallet"] -->|optional HTTPS| G["Gateway ×2–5"]
  G -->|reserve and enqueue| P["PostgreSQL writer"]
  P -->|WAL| S1["Standby 1"]
  P -->|WAL| S2["Standby 2"]
  P -->|outbox| D["Publishers ×2"]
  D --> R["Redis Streams"]
  R --> F["Fraud ×2"]
  F -->|decision| P
  P -->|approved jobs| C["Provider workers ×2–4"]
  C -->|outcome| P
  R --> L["Ledger ×2"]
  L -->|settlement| P
```

The workloads use separate pods and share one financial database. CloudNativePG manages a writer and two standbys on distinct Kubernetes nodes. Commits require a synchronous acknowledgement from at least one standby. Losing both standbys can halt commits. Clients use the operator's writer service through the generated application secret. A dedicated Redis instance uses an append-only file on a PVC. Losing that instance temporarily interrupts rate limiting and stream delivery. PostgreSQL retains financial state and outstanding work.

The gateway and charge workers each target 65% CPU against a 100m request. The publisher, fraud engine and ledger each start with two replicas. A CPU autoscaler cannot detect a blocked network request. Monitor dispatch lag, the readiness probes and reconciliation. Disruption budgets protect one ready replica during voluntary evictions. They cannot cover simultaneous node failures.

Each fraud pod decides up to 50 payments in one transaction, and each ledger pod posts up to 50. `FRAUD_BATCH_SIZE` and `LEDGER_BATCH_SIZE` change the limits. If a batch rolls back, its payments are handled one by one. The following setting applies only to that path. To overlap independent database waits, set `SWITCH_FRAUD_CONCURRENCY` to an integer from 1 to 6 before rendering. The renderer passes this to Python as `FRAUD_CONCURRENCY`. Measure the full path, including ledger backlog, before increasing it. Before batching, the [three-delivery experiment](verification/cluster.md#where-the-time-went) did not show an improvement. CPU inference stays on the event loop. The sender's advisory lock still protects the rolling hourly limit and each delivery retains its own trace. Reclaimed and new batches share the same bound. The consumer waits for active siblings to finish before reconnecting after a broker error.

## Bring up a fresh cluster

Use Bash, Node.js 22.15 or later, kubectl, a trusted cluster with three schedulable nodes, a default storage class, Metrics Server and [CloudNativePG](https://cloudnative-pg.io/docs/1.28/installation_upgrade/). The [drill workflow](../.github/workflows/cluster.yml) pins the tested operator manifest and k3d binary by digest. Confirm the selected context before running any writes.

Build the three images from this checkout, publish them to a registry the nodes can read, and run the bootstrap from the repository root. The example assumes an existing registry under your control. The workflow instead imports its images directly into a disposable cluster.

```bash
kubectl config current-context
kubectl get nodes
kubectl top nodes
export SWITCH_NAMESPACE=payment-sandbox
export SWITCH_REGISTRY=registry.example.org/your-project
export SWITCH_TAG="$(git rev-parse HEAD)"
for service in gateway ledger-service ai-engine; do
  docker build -t "$SWITCH_REGISTRY/$service:$SWITCH_TAG" "$service"
  docker push "$SWITCH_REGISTRY/$service:$SWITCH_TAG"
done
bash infra/k8s/bootstrap.sh
kubectl -n "$SWITCH_NAMESPACE" get pods,hpa,pdb,cluster.postgresql.cnpg.io
kubectl -n "$SWITCH_NAMESPACE" port-forward service/gateway 3000:3000
```

Open [the wallet](http://127.0.0.1:3000) and register disposable accounts. In a second terminal run `node tests/integration/public-smoke.cjs http://127.0.0.1:3000` to exercise registration, top-up, payment, replay and both balances. The script creates two accounts and leaves their audit trail intact.

The bootstrap refuses to reuse a namespace. It generates independent credentials, creates the database, runs schema initialization and migrations 003 and 004, then deploys the workloads. It does not install the operator. For application-only upgrades set a new image tag and run `node infra/k8s/render.cjs | kubectl -n "$SWITCH_NAMESPACE" apply -f -`. Check each rollout. For schema changes follow the [upgrade procedure](recovery.md#upgrade). Take and restore-test backups independently. Streaming replication also copies accidental changes.

## Optional public HTTPS endpoint

Use a dedicated sandbox with fresh credentials and no real customer information. The default installation publishes no host ports. Supply an existing Ingress controller, a DNS name pointed at it and a TLS secret for that name in the same namespace. Configure the controller to redirect HTTP to HTTPS and to enforce request and account creation limits. Scope any trusted proxy setting to the actual controller network. Without it, authentication throttling can share the ingress IP across visitors.

Keep `SWITCH_PUBLIC_HOST` set for every workload render while the Ingress exists. This enables guest mode on the gateway, restricts signups to synthetic addresses and hides operator endpoints. Keep the registry, image tag and namespace from the bootstrap. Wait for the restricted gateway rollout before applying the routing rules.

```bash
export SWITCH_PUBLIC_HOST=demo.example.org
export SWITCH_INGRESS_CLASS=traefik
export SWITCH_TLS_SECRET=demo-tls
kubectl -n "$SWITCH_NAMESPACE" get secret "$SWITCH_TLS_SECRET" -o name
node infra/k8s/render.cjs | kubectl -n "$SWITCH_NAMESPACE" apply -f -
kubectl -n "$SWITCH_NAMESPACE" rollout status deployment/gateway
node infra/public/ingress.cjs | kubectl -n "$SWITCH_NAMESPACE" apply --dry-run=server -f -
node infra/public/ingress.cjs | kubectl -n "$SWITCH_NAMESPACE" apply -f -
node tests/integration/public-smoke.cjs "https://$SWITCH_PUBLIC_HOST"
```

Only the wallet assets, health, authentication, wallets and payments routes are included. The HTTPS check requires the edge to reject the metrics, operator and reviewer endpoints before it creates accounts. The sandbox allows self-service registration and simulated top-ups. Do not put Stripe keys into it. Restrict access at your edge if you need invitation-only use. For withdrawal, remove the `switch-sandbox` Ingress and its DNS record. The database and volumes remain intact.

## Reproduce the failure drill

After all transfers settle and before the promotion check, the drill reads the [five fraud stage histograms](operations.md#fraud-decision-latency) on both fresh fraud pods. The JSON artifact includes `fraudTiming` with sample counts and arithmetic means in milliseconds. Each mean divides the combined sums by the combined count, so a less busy pod has proportionally less weight. An unavailable wall-clock mean is `null`. The drill rejects incomplete decision counts, including loss of measurements after a worker restart. This check assumes an isolated run with no other transfers. No raw scrapes are published.

The [workflow](../.github/workflows/cluster.yml) builds all three images on a hosted runner and imports them into three k3d nodes. It creates and discards its own cluster. The [drill](../tests/integration/cluster-drill.sh) refuses to run outside GitHub Actions, the dedicated namespace and the expected k3d context. Never run the destructive drill against a shared database.

Check the workflow log for the number of synchronous candidates, peak ready gateway count, replacement of a stream publisher, distinct primary names, unchanged receipt digest and the post-promotion write. When a drill fails, use the pod events and migration logs in the diagnostics step to distinguish startup failures from payment failures.

### Client retries during primary replacement

The [replay probe](../tests/load/promotion.cjs) runs inside the load pod. It signs a fresh token for one sender and repeats that sender's first $0.50 POST with the original body and idempotency key. The drill waits for an exact match before deleting the primary. Every successful attempt must return HTTP 201 and the entire original acceptance response, including its payment ID. That response still says `pending` even after settlement. The separate receipt digest and reconciliation checks verify the final state.

The client sends one request at a time and allows two seconds for the headers and body. It waits 500 ms between attempts, extended to one second when the gateway signals [database unavailability](recovery.md#during-database-failover). A conflict, unexpected HTTP status below 500, changed acceptance or incorrect database retry instruction fails the drill. The client counts HTTP 5xx responses, network errors and timeouts separately. The `databaseUnavailable` counter is a subset of `serverErrors`. It counts HTTP 503 replies carrying the specific outage code and retry header.

The probe requires three consecutive matches from requests started after the runner signals that it observed a new primary. It samples for up to five minutes to measure the transition. The browser wallet has a shorter retry budget. The [first recorded probe](verification/cluster.md#what-a-retrying-client-saw) used a fixed 500 ms wait for every reply.

The Actions summary and `promotionReplay` in the JSON artifact include the longest interval between successful replies from this client, measured with its monotonic clock. That gap includes retry waits and request latency. A healthy service can have a gap of 500 ms or more. The operator's promotion interval is timed separately. Neither measurement gives exact downtime or availability for new payments. The probe removes the saved response from the pod before its first request. Only aggregate counts and timings leave the pod for this check.
