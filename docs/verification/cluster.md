# Replicated payment switch under burst load

The [recovery workflow](../../.github/workflows/cluster.yml) deploys a fresh three-node k3d cluster, runs a simulated workload and replaces the PostgreSQL primary. See the [aggregate results and receipt digests](cluster.json), [driver](../../tests/load/cluster.cjs) and [reproduction steps](../cluster.md). Every row below comes from a completed Actions job. Further runs publish their timings in the job summary and a JSON artifact.

The table shows the sequential baselines. The separate concurrency experiment is included below and in the JSON.

| Commit and job | Clients × payments | Settled | Exact retries | Accepted/s | HTTP p95 | Pending to settled p95 | Elapsed through settlement | Primary changed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [6e31b5b](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/runs/53084694918/job/164382246010) | 32 × 64 | 2048 | 32 | 182.75 | 277.86 ms | 8.896 s | 19.834 s | 184 s |
| [8c36e63](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/runs/53085858492/job/164385925041) | 64 × 128 | 8192 | 64 | 192.26 | 583.31 ms | 44.780 s | 84.726 s | 13 s |
| [cafb4e3](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/runs/53087219863/job/164390496807) | 64 × 128 | 8192 | 64 | 203.58 | 510.57 ms | 33.669 s | 74.35 s | 13 s |
| [bc80943](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/runs/53088470079/job/164394266233) | 64 × 128 | 8192 | 64 | 216.99 | 480.9 ms | 29.238 s | 66.784 s | 13 s |

No reconciliation issues were found in these runs. Each client used an independent funded sender, one recipient and sequential $0.50 requests. Each retried its first request with the same idempotency key. The driver required HTTP 201, the same ID on replay, a unique settlement matching each accepted ID, sender, recipient, currency and amount, and exact balances after draining.

HTTP timings measure the initial POSTs. Throughput divides unique payments by elapsed submission time including retries. The driver polls for completion every 500 ms. Payment timestamps come from PostgreSQL. They include queueing and execution between recorded states. The authorizations were simulated and the fraud worker used its fallback rules.

## Where the time went

The [instrumented run](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/runs/53088470079/job/164394266233) recorded the following distribution with one in-flight delivery per fraud consumer. Each consumer processed ten Redis messages sequentially.

| State change | Includes | p50 | p95 | p99 |
| --- | --- | ---: | ---: | ---: |
| Pending → approved | Publication, fraud queue and decision | 27,684.52 ms | 28,784.10 ms | 28,878.08 ms |
| Approved → completed | Provider queue and simulated charge | 162.48 ms | 335.03 ms | 544.80 ms |
| Completed → settled | Publication, ledger queue and posting | 353.35 ms | 785.01 ms | 1,036.24 ms |
| Pending → settled | Entire processing path | 28,197.67 ms | 29,238.40 ms | 29,361.98 ms |

The long delay occurred before the approval event. These measurements cannot separate queueing from the time spent in an individual query or model call. Percentiles from different stages cannot be added.

Later [cluster drills](../cluster.md#reproduce-the-failure-drill) also break down creation to publication, time in the Redis queue, lookup, scoring and decision commit. These are per-stage means from worker metrics. The original PostgreSQL percentiles remain in the summary for comparison. The worker timer starts from the ledger creation timestamp, which can precede the first recorded event, and ends after the decision commits.

In a [follow-up experiment](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/runs/53089665044/job/164398041390) with three concurrent deliveries per fraud consumer, all 8,192 payments settled. The p95 values were 42.15 s before approval, 338 ms from approval to completion and 10.13 s from completion to settlement. Total p95 was 45.80 s and acceptance averaged 140.02/s. This failed to demonstrate an improvement. Fresh runners can have different CPU and storage performance, so the change alone cannot explain the difference. The default remains one delivery at a time. Use the configuration option to repeat the experiment on a fixed cluster.

## Why the fraud queue fell behind

Two local causes explained the queue. Neither was the model or the replicated commit.

1. **The decision query read every sender's payments.** The worker prepared its statements while the tables were nearly empty and kept those plans as they grew. Without fresh statistics PostgreSQL also chose indexes that do not start with the sender. One captured decision discarded about 4,100 rows belonging to other payments, so each decision became slower as traffic rose. The query now looks up one payment by ID, always searches by sender and is planned on each use. A test fails if other senders add to its cost.
2. **Wallet locks made unrelated work wait.** A fraud decision locked the sender's wallet, and accepting a payment locked the recipient's. Decisions now take a separate lock per sender. Acceptance locks only the sender.

The fraud worker and ledger also handle up to 50 payments per commit. Batching alone looked like a fix, but it held wallet locks for longer and slowed acceptance from about 290 to 125 payments per second. The shorter queue came from fewer arrivals, so compare versions at the same arrival rate.

The following runs used one Windows laptop with PostgreSQL 18.6, one synchronous standby, Redis, two of each worker and the simulated provider. Each row covers three runs of each version.

| Load | Measure | Before (`c28876d`) | After |
| --- | --- | ---: | ---: |
| 6,144 payments paced at 200/s | Fraud stage p95 | 2.8–8.1 s | 0.31–0.38 s |
| | Pending to settled p95 | 3.1–8.5 s | 0.9–1.1 s |
| | HTTP p95 | 159–172 ms | 72–113 ms |

Reconciliation found no issues. Without pacing, 8,192 payments took 61–66 s to settle before (three runs) and 29–34 s after (two runs). Acceptance then reaches about 430–590/s, which still exceeds what two fraud workers can decide, so a queue forms under a flat-out burst. These numbers are not comparable with the Kubernetes table. The drill has not yet run with these changes.

## Recovery evidence

- The first run used a client inside a gateway container. The larger runs used a dedicated client pod, observed two ready gateways growing to five, and replaced one active stream publisher during the workload. The provider worker also has a CPU autoscaler. No provider scale-out is required for this test.
- CloudNativePG reported two streaming synchronous candidates before load. The database required an acknowledgement from at least one standby. After draining, the drill deleted the writer pod with Kubernetes graceful termination enabled. A different writer was detected after 184 seconds in the original configuration and 13 seconds in each of the next three runs. The later configuration limits the wait for client disconnects to 10 seconds and allows up to 120 seconds for shutdown.
- The driver checked a digest of all sorted settlement receipts and reconciled both before and after promotion. It then posted a fresh transfer through the gateway and retried it. Exactly one new settlement was observed and reconciliation remained clean.

### What a retrying client saw

In [run 53101796063](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/runs/53101796063/job/164436217524), the operator reported a different primary after **14 seconds**. During the [replay probe](../cluster.md#client-retries-during-primary-replacement), the longest gap between successful replies was **2.586 seconds**. These measurements answer different questions. The first times the control plane. The second includes a 500 ms pause between attempts, request latency and retries from one client inside the cluster.

Of 31 attempts, 27 returned the complete original HTTP 201 response and four returned HTTP 5xx. There were no timeouts or network errors. The last three requests started after the new primary was observed and all matched. The digest of 8,192 settled transfers stayed unchanged, reconciliation found zero issues, and a fresh payment settled once after replay. A client must keep the original idempotency key and request body when retrying an ambiguous result.

## Limits

k3d 5.9.0, K3s v1.34.3-k3s1 and CloudNativePG 1.28.4 ran on a single GitHub-hosted Linux runner. The three nodes share a physical failure domain. The drill measures a short burst and controlled pod replacement. The sampled retry gap cannot establish exact downtime. Sustained throughput, a node power loss, a zone outage, new payments during promotion and a production payment provider were outside this drill. The [public wallet](../hosted.md) uses a smaller, separate deployment.
