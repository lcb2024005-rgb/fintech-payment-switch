# Wallet contention and settlement

The [simulated pipeline](../../tests/integration/pipeline.test.cjs) runs the [wallet workload](../../tests/load/wallet_contention.cjs) after its payment and refund checks. It uses a loopback HTTP listener, a Python fraud worker, a stream publisher, two charge worker processes and the ledger consumer. The provider is simulated. No Stripe key is needed.

## Results from ten runs

All **1,200 funded requests** settled once, including the warm-up transfers. All 300 requests beyond the funded amounts returned HTTP 422. Reconciliation found no differences. The two measured scenarios had similar settlement p95s, and the run-to-run variation was larger than the difference between them.

| Scenario | Settled | Rejected | HTTP p50 | HTTP p95 | Pending to settled p50 | Pending to settled p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Shared sender | 480 | 120 | 35.62 | 86.97 | 1,293.84 | 1,605.99 |
| Independent senders | 480 | 120 | 28.59 | 93.61 | 1,306.69 | 1,616.73 |
| Warm-up | 240 | 60 | 37.55 | 186.62 | 1,387.08 | 1,536.49 |

All times are milliseconds. Each timing cell is the median of ten run-level percentiles, calculated from the [recorded results](wallet-contention.csv) for `warmup-separated`. For example, HTTP p95 ranged from 37.41 to 222.16 ms with a shared sender and 26.63 to 267.80 ms with independent senders. The slowest warm-up had an HTTP p95 of 3,251.06 ms.

The local runs used Windows, Node 26.13.0, Python 3.11.18, PostgreSQL 18.6 and a fresh fakeredis 2.42.1 TCP server for each run. The gateway and each Node worker had six database connections available. The fraud worker used fallback scoring. CI runs the same correctness checks with Redis 7. Latency varies with the host, transport, connection setup and worker polling. These short bursts establish correctness under contention and do not estimate production throughput.

## What the test checks

Six clients each send four $0.50 payments in sequence. Every client has its own recipient. In one scenario the clients share a $12 payer wallet. In the other they each have a $2 payer wallet. The same $12 must move in either case. After all funded requests return, each client attempts one more payment. Those six requests must return HTTP 422 for insufficient funds, whether the earlier transfers are still reserved or already settled.

The test checks each accepted ID against a distinct posting with the expected debit account, credit account and amount. Every payer must finish at zero and each recipient at $2. It also runs full reconciliation before and after the workload.

## Repeat the experiment

Install the [test dependencies](../../README.md#testing) and set `TEST_DATABASE_URL` and `TEST_REDIS_URL` to disposable PostgreSQL and Redis 7 instances. From the repository root, run the following PowerShell commands. The pipeline uses a new schema and unique streams each time.

```powershell
$previousProvider = $env:TEST_PROVIDER
$previousOrder = $env:TEST_WALLET_FIRST
try {
  $env:TEST_PROVIDER = 'simulated'
  foreach ($trial in 1..10) {
    $env:TEST_WALLET_FIRST = if ($trial % 2) { 'shared' } else { 'independent' }
    npm.cmd --prefix gateway run test:pipeline
    if ($LASTEXITCODE -ne 0) { throw "Pipeline trial $trial failed" }
  }
} finally {
  $env:TEST_PROVIDER = $previousProvider
  $env:TEST_WALLET_FIRST = $previousOrder
}
```

Each run prints three `wallet load` JSON records. The first burst uses six independent senders and is reported separately as `warmup`. Four more bursts use fresh wallets, first in the selected order and then in reverse. The two bursts per scenario give 48 funded timings per run. Rejections are excluded from latency percentiles.

- **HTTP acceptance** measures the client's elapsed time from starting the loopback request through receiving and parsing the HTTP 201 response. The client and gateway share one Node.js process.
- **Pending to settled** uses the two PostgreSQL event timestamps for the payment. This interval starts inside the acceptance transaction and ends inside the settlement transaction. Polling waits for completion and adds no time to this metric. The two metrics overlap and should not be added.

## Why separate the warm-up

In preliminary runs without a dedicated warm-up, the first scenario consistently had the higher HTTP p95. Over five runs starting with the shared wallet, the median p95 was 137.69 ms for shared and 45.12 ms for independent wallets. Starting with independent wallets for five more runs reversed the result to 59.40 ms for shared and 149.98 ms for independent wallets. The test now reports the initial burst separately so the order effect is visible.
