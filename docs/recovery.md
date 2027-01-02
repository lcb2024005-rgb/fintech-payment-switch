# Recovering a payment

A successful HTTP request commits a reservation and a durable job. Settlement happens later. Read the ordered events to find the last committed step. The same history captures changes from the gateway, the Python worker and the ledger.

## Retrying a write after a timeout

Retry an interrupted payment request with the same account, URL, body and `Idempotency-Key`. A timeout can happen after the database commits. A new key could reserve the funds twice. A successful retry returns the original acceptance. Read the payment by ID to see its current state.

Every request goes through authentication and validation. On a single gateway, overlapping attempts with the same user, operation, key, target and payload share one database transaction. A caller disconnecting does not cancel that transaction for other callers. If the transaction fails, callers waiting on it see the failure and the next attempt checks PostgreSQL again. The gateway removes the in-memory record as soon as the attempt finishes.

Each replica has its own in-memory map. The unique key in PostgreSQL still serializes competing claims across replicas. The response, reservation and fraud job commit together. Changing the payload or resource for a committed key returns `409`. A transaction whose rollback fails loses its pool connection so the next request cannot inherit its state.

### During database failover

If PostgreSQL disconnects while accepting a payment, the gateway can lose the acknowledgement after a successful commit. It discards the failed connection. It leaves the retry decision to the client so it can reuse the original key. The [database adapter](../gateway/src/config/database.js) distinguishes known connection, startup and capacity errors from SQL mistakes. A recognized outage returns HTTP `503`, `Retry-After: 1` and `Cache-Control: no-store`. A keyed payment receives this body.

```json
{
  "error": "Service Unavailable",
  "code": "DATABASE_UNAVAILABLE",
  "message": "Confirmation unavailable. Retry with the same Idempotency-Key and request body."
}
```

The [wallet](../gateway/public/client.js) automatically retries a keyed write at most twice when it receives this code, status and one-second retry instruction together. It waits one second before the first retry and two seconds before the second, each with up to 249 ms of random delay. It keeps the original payload and key, including across a token refresh. It leaves unkeyed writes, conflicts, network failures and other server errors for manual recovery. If confirmation remains unavailable, check the transaction history before starting another payment.

The [integration tests](../tests/integration/recovery.test.cjs) disconnect a real client while it waits for a wallet lock. A separate test lets PostgreSQL commit, then simulates losing the acknowledgement. Six retries must recover the stored response and leave one reservation and one fraud job. The [Kubernetes drill](cluster.md#client-retries-during-primary-replacement) also probes the gateway while replacing the primary.

### When a retry is rate limited

The gateway can return HTTP `429` before checking an idempotency key. An earlier attempt may already have committed. Keep the confirmation window open. The wallet keeps the key and request body together, disables edits, and shows a countdown using the gateway's `Retry-After` value in seconds. When the countdown ends, choose **Retry** to check the original request. The timer never submits anything. The same protection applies to refunds and dispute actions.

A network failure or HTTP `408` also keeps the request available for manual retry. After a definitive rejection such as insufficient available funds, the form allows corrections. If you close the window or reload, check your history before creating a new request. The browser keeps the pending key in memory only.

The [Chrome test](../tests/browser/operations.cjs) posts a simulated payment to the gateway and lets PostgreSQL commit it. It substitutes a database outage response for the first acknowledgement and a two-second rate limit for the automatic retry. A manual retry must recover the complete original response with one payment and one fraud job. A separate refund scenario checks that a form submission cannot bypass the wait and an edit after rejection gets a fresh key.

### Retry pressure test

The [recovery suite](../tests/integration/recovery.test.cjs) starts two Node worker threads with independent controller instances and two-connection PostgreSQL pools. Each submits 32 copies of the same payment in one burst. The table counts transaction checkouts after authentication, excluding HTTP and authentication queries.

| Per replica | Before at `1888969` | With overlapping retries shared |
| --- | ---: | ---: |
| Transaction connection checkouts | 32 | 1 |
| Requests waiting for a connection immediately after submission | 30 | 0 |

The test checks that both replicas return one payment ID and that PostgreSQL records one reservation and one fraud job. A separate HTTP test drops the socket after the gateway prepares the `201` and retries the original request. The burst numbers apply to identical overlapping attempts. Distinct keys, requests arriving later and authentication queries still use the pool.

Prometheus exposes `payment_idempotency_coalesced_total` for attempts that joined an existing write and `payment_idempotency_inflight` for distinct writes currently active or waiting for a connection on each gateway. Neither metric includes user IDs or keys.

## Try a worker outage

Use a disposable local stack in simulated mode. Complete the [quick start](../README.md#quick-start) in a PowerShell session so `$api`, `$alice` and `$bob` exist. Clear the host database override before running Compose. This exercise pauses provider work for the local stack.

```powershell
Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
$auth = @{ Authorization = "Bearer $($alice.token)" }
$headers = $auth.Clone()
$headers['Idempotency-Key'] = [guid]::NewGuid().ToString()
$body = @{ recipientId = $bob.user.id; amount = '12.34' } | ConvertTo-Json
function Submit-DemoTransfer {
  Invoke-RestMethod "$api/payments" -Method Post -Headers $headers -ContentType application/json -Body $body
}
docker compose stop charge-worker
try {
  $id = (Submit-DemoTransfer).payment.id
  if ((Submit-DemoTransfer).payment.id -ne $id) { throw 'Replay created a second transfer' }
  Start-Sleep -Seconds 3
  (Invoke-RestMethod "$api/payments/$id/events" -Headers $auth).events
  (Invoke-RestMethod "$api/wallets/$($alice.user.id)" -Headers $auth).wallet
} finally {
  docker compose start charge-worker
}
```

With the default fallback rules, expect `pending` followed by `approved`. The posted balance stays unchanged and the available balance falls by $12.34. When the worker comes back, watch for `settling` and `settled`. The stored POST response still describes the initial acceptance.

```powershell
function Wait-DemoSettlement([string]$transferId) {
  for ($i = 0; $i -lt 60; $i++) {
    $payment = (Invoke-RestMethod "$api/payments/$transferId" -Headers $auth).payment
    if ($payment.status -eq 'settled') { return $payment }
    if ($payment.status -in 'failed','blocked','canceled') { throw $payment.status }
    Start-Sleep -Seconds 1
  }
  throw 'Inspect the timeline and worker logs'
}
Wait-DemoSettlement $id
(Invoke-RestMethod "$api/payments/$id/events" -Headers $auth).events
```

## Return part of a simulated transfer

Bob can now return $2.34 to Alice. The original stays settled. A separate refund reserves Bob's funds, debits Bob and credits Alice when the ledger posts. The net transfer is $10.00.

```powershell
$refundHeaders = @{ Authorization = "Bearer $($bob.token)"; 'Idempotency-Key' = [guid]::NewGuid().ToString() }
$r = Invoke-RestMethod "$api/payments/$id/refunds" -Method Post -Headers $refundHeaders -ContentType application/json -Body '{"amount":"2.34"}'
Wait-DemoSettlement $r.refund.id
(Invoke-RestMethod "$api/wallets/$($alice.user.id)/statement?limit=5" -Headers $auth).entries
```

- The simulator accepts an amount-only request and returns 201 after simulated confirmation. Include a nonempty `reason` for the full asynchronous provider flow in either mode. That path returns 202 with a refund ID. The API accepts a positive amount with up to two decimal places. One cent is the smallest refund. The original recipient is the only authorized caller. The payment fixes both wallets and USD currency.
- The gateway locks the original, locks wallets in user ID order and rechecks both limits. All accepted portions count toward the cap, including those waiting for settlement. Insufficient funds return `422`. Exceeding the cap returns `409` for asynchronous requests and `422` for the simulator shortcut. An open dispute or a provider mismatch returns `409`.
- Each successful write has a durable key scoped to its user and operation. Reuse that key to retry the same URL and body. A different original payment with that key returns `409`.
- `GET /wallets/:id/statement` returns signed decimal strings. Pass the last response's `next` value as `before` for the next page. The query orders by posting timestamp and payment ID. Pending reservations are visible on the balance endpoint.
- To cancel before approval, send `POST /payments/:id/cancel` as the sender with a new idempotency key. The cancellation and the fraud decision compete for the same row. A later cancellation receives `409`. Only the winner can change the state.

The [USD journal](payment-integrity.md#double-entry-ledger) stores two signed postings per movement. Reconciliation reads `journal_postings` to rebuild balances, then checks settlement receipts, refund direction, caps and reservations. The historical benchmark below predates the journal.

## Full reconciliation benchmark

The [reconciler](../gateway/src/services/reconcile.js) reads every payment event in sequence, checks state transitions and compares each final event with its ledger entry. It checks outstanding jobs and recomputes balances in the same database snapshot. It returns the first 100 findings in deterministic order with the total count.

An initial plan spent 1.63 seconds reading 143,360 events through the original index and 25 ms checking for missing jobs. [Migration 004](../scripts/migrations/004_recovery.sql) now includes `status` and `snapshot` in the existing `(payment_id, sequence)` index. PostgreSQL can answer the history check directly from the index on pages marked all-visible. The SQL and audit scope are unchanged.

Run `node tests/load/reconciliation_plan.cjs` with the gateway dependencies installed and `TEST_DATABASE_URL` pointing to disposable PostgreSQL. The [benchmark](../tests/load/reconciliation_plan.cjs) creates a private schema, records 32,768 settled and 8,192 open payments through the lifecycle triggers, and creates 110,592 outbox jobs. It vacuums and analyzes the fixture, alternates the two index definitions on the same rows, and drops the schema at the end.

These local PostgreSQL 18.6 measurements use `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`. Each index went first in two of four pairs. Index builds and a warm-up after each build are excluded.

| Measurement | Original index | Covering index |
| --- | ---: | ---: |
| Full reconciliation runs in ms | 3,438.646 / 3,714.084 / 3,334.052 / 2,820.644 | 1,317.600 / 1,658.660 / 1,713.607 / 1,346.126 |
| Median execution time | 3,386.349 ms | 1,502.393 ms |
| Shared buffer hits plus reads per audit | 160,592 | 17,560 |
| Buffer accesses for the event scan | 144,059 | 1,027 |
| Index size in bytes | 5,849,088 | 8,462,336 |

Median execution time fell 55.6% on this fixture. The covering index used 44.7% more space. Its index-only scans needed zero heap fetches after vacuum. Newly inserted events may still need heap reads. These trials used two wallets and no concurrent writers. They do not measure write overhead or production throughput.

The benchmark also marks 137 pending fraud jobs as processed in a transaction. It verifies the first 100 missing-job IDs and the total of 137, rolls back and requires a clean audit. The [upgrade tests](../tests/integration/recovery.test.cjs) check that rerunning 004 preserves history and avoids rebuilding the new index. For an existing installation follow the [upgrade procedure](#upgrade) and allow time for the original index to be rebuilt under lock.

## Wallet statement pagination

Use the last response's `next` payment ID as `before` until `next` is null. Each page contains up to 100 entries. PostgreSQL compares the original timestamp at full precision, then the payment ID for ties. Legacy entries without a timestamp sort last and keep `postedAt: null`. A cursor belonging to another wallet returns an empty page. Newer postings do not shift the cursor. Pages are separate reads, so refresh the first page for new activity.

The [statement query](../gateway/src/services/statement.js) reads outgoing settlements, incoming settlements and top-ups in index order. A page of 20 needs at most 21 candidates from each source, including the extra entry used to detect a next page. This bounds the final sort to 63 candidates. Migration 004 adds two settlement indexes and one partial top-up index. They use more storage and add work to writes. If the database already has an earlier version of migration 004, follow the [upgrade procedure](#upgrade) to install the indexes.

### Reproduce the measurement

Install the gateway dependencies and point `TEST_DATABASE_URL` at disposable PostgreSQL. Run `node tests/load/statement_plan.cjs`. It creates a private schema with 90,000 synthetic settlements and 10,000 top-ups for one wallet. It checks payment IDs, entry types and signed amounts on both pages, prints the execution plans' scan counts and drops the schema.

These are shared buffer hits plus reads from local PostgreSQL 18.6 with the same fixture and 20-entry pages. The deep page uses a cursor after 90,000 entries.

| Page | Before at `4028811` | With statement indexes and per-source limits |
| --- | ---: | ---: |
| First | 1,822 | 183 |
| Deep | 649 | 195 |

The original first page sorted 10,000 top-ups. With the new query each source returned 21 candidates on both pages. The counts describe this fixture and query plan. Cache state, data distribution and PostgreSQL version can change the results.

## Hourly limits for delayed payments

The fraud worker checks the sender's approved, processing, completed and settled v2 payments using their creation times in PostgreSQL. Each decision takes an advisory lock for the sender and reads a fresh snapshot after acquiring it. This serializes concurrent approvals while allowing different senders to proceed independently. The lock is separate from the wallet, so a sender can submit another payment while earlier ones are being decided.

An older payment may reach the worker after newer payments have already been approved. The worker checks every rolling hour containing the candidate, including windows ending at those later payments. An hour includes its end and excludes its start. Payments exactly 60 minutes apart never share a window. A total equal to the configured limit passes, and the rule applies only when a window contains at least two payments.

For example, consider two approved $4,000 transfers and a delayed $3,000 request created at noon. With a $10,000 limit, transfers at 11:20 and 12:40 permit the request because no hour contains all three. Transfers at 11:40 and 12:20 cause a block. The worker records `hourly_limit` and leaves the blocked request without a charge job.

### Fraud decision database benchmark

The fraud worker reads a pending payment with a single autocommit query. It releases the connection during scoring. The decision then opens an explicit transaction and acquires the sender wallet lock before the hourly check. These remain separate SQL statements so the check sees the commit that released a contested lock. Only a successful pending-to-approved update supplies a row for the charge outbox insert. The decision, audit event and job roll back together if the insert fails.

Set `TEST_DATABASE_URL` to a disposable database and run `python ai-engine/measure_decision.py` from the repository root. The [benchmark](../ai-engine/measure_decision.py) creates a fresh schema with migrations 003 and 004. Two asynchronous tasks use the worker's database pool with disjoint senders. One warm-up payment per sender precedes 128 measured payments per sender. Each $0.50 transfer stays within the $10,000 hourly limit. A repeated decision must be a no-op. The script checks that each of the 8,256 approvals, including warm-up, has its own pending charge job before dropping the schema.

The measured interval covers the canonical read, fixed approval, hourly check and durable write. It excludes fixture setup, warm-up, the final retry and verification. It does not exercise the model, Redis, a payment provider or settlement. For queue time and end-to-end measurements, use the [cluster drill](cluster.md#reproduce-the-failure-drill).

#### Local comparison

Eight consecutive runs used PostgreSQL 18.6 on one Windows machine with Psycopg 3.2.4 and a loopback connection. Each run had 8,192 timed approvals. To repeat the comparison, copy the same benchmark script into `ai-engine/` in a separate checkout of [the baseline](https://github.com/lcb2024005-rgb/fintech-payment-switch/tree/1a70a7c), use the same Python environment and database, and run the two checkouts in the order below. Each invocation imports its own checkout's database module.

| Run | Version | Elapsed (s) | Decisions/s | Mean lookup (ms) | Mean write including commit (ms) |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | 1a70a7c | 26.527 | 308.81 | 1.182 | 5.288 |
| 2 | Revised | 20.154 | 406.46 | 0.554 | 4.347 |
| 3 | Revised | 20.466 | 400.28 | 0.556 | 4.439 |
| 4 | 1a70a7c | 32.085 | 255.32 | 1.481 | 6.350 |
| 5 | Revised | 30.665 | 267.15 | 0.849 | 6.632 |
| 6 | 1a70a7c | 20.224 | 405.06 | 0.894 | 4.041 |
| 7 | 1a70a7c | 19.370 | 422.91 | 0.870 | 3.837 |
| 8 | Revised | 16.916 | 484.28 | 0.463 | 3.665 |

All eight runs verified exactly one pending charge job per approval. The median of the four lookup means fell from 1.038 ms to 0.555 ms. Median throughput rose from 356.94 to 403.37 decisions/s. The revised path was faster in three of four adjacent pairs. The third pair reversed this trend, so repeat on the intended deployment before estimating capacity. These trials compare both changes together and do not isolate their individual effects.

The database tests also hold a sender lock until another decision is visibly waiting, commit a competing approval and require the waiting decision to block the transfer. A forced outbox insert failure leaves the original payment pending with no extra history. Retrying it concurrently creates a single charge job.

### Check the decision query

With `TEST_DATABASE_URL` set to a disposable database, run `python -m pytest ai-engine/tests/test_hourly_limit.py -q` and `python ai-engine/measure_hourly_limit.py`. The plan script creates a private schema, loads 50,000 transfers per sender and runs the worker's query with and without the `hourly_sender_payments` index from migration 004. It rolls back the temporary index removal and drops its schema on exit.

The candidate adds $1 to $60 of recent transfers. Both plans blocked it at a $60 limit and approved it at $61. On PostgreSQL 18.6, the $61 check produced these results after vacuum and analysis.

| History lookup | Index entries returned | Shared block accesses | Execution time |
| --- | ---: | ---: | ---: |
| Creation time alone | 50,061 | 1,216 | 26.837 ms |
| Sender and creation time | 60 | 7 | 0.101 ms |

These are individual warm query plans on synthetic data. The second sender's 50,000 transfers all fall inside the last hour. Real results depend on account activity, cache state and table maintenance. The measurement excludes time waiting for a wallet lock and recording the decision.

## Provider review

The 23-hour limit is a local safeguard for Stripe test **creates**. The request key is `payment:<payment UUID>` or `refund:<refund UUID>`. A bound reference can be retrieved past that limit. An unknown outcome remains reserved. The failed job itself is the review case.

1. A database administrator grants a separate active account access by inserting its user UUID into `payment_reviewers(user_id)`. No public endpoint grants this permission. Removing the row revokes access. Neither participant can review their own transfer.
2. With that account's Bearer token, call `GET /api/v1/reviews`. Pages contain at most 50 rows in job UUID order. Pass `next` as `?after=` until it is null. Even a full page returns null if no other eligible job was visible to that query. Restart from the first page to catch new cases with earlier UUIDs. The response includes the job ID, payment ID, amount and up to five signed callback references. A reference is a lead for investigation.
3. Check the test provider's record. Call `POST /api/v1/reviews/:jobId/verify` with `{"intentId":"pi_..."}` for a charge or `{"refundId":"re_..."}` for a refund. The gateway retrieves that object from the configured Stripe test account. There is no endpoint to force success, release funds by hand or submit a new charge.
4. Verification checks the reference, test mode, internal payment UUID, currency, original amount and received amount. A success queues settlement. A zero-received charge cancellation releases the reservation. For a refund, the reference must match the original payment intent, refund UUID, currency and amount. A confirmed refund failure or cancellation releases the return hold and reopens any associated approved dispute. The gateway rechecks reviewer access and the payment under lock after the network call.
5. A mismatched or unfinished intent returns `409`. An unavailable lookup returns `503`. Both preserve the reservation and record the attempt. An already closed, inaccessible or missing case returns `404`. Concurrent successful reviews can resolve a case once.

A signed final webhook is reduced to event ID, payment and intent IDs, cents, outcome and receipt time. It cannot establish the initial binding. If it arrives early, the binding transaction checks the inbox for an exact match. Two conflicting early outcomes leave the worker polling. Neither the raw webhook nor a client secret goes into the inbox.

### Provider review query plans

The [review queries](../gateway/src/services/reviewQueries.js) look up one ledger row per failed job using the existing unique payment index. A missing or malformed payment ID cannot trigger a provider lookup or break a page. Such jobs stay failed and need separate investigation. The list can still examine every failed job after the cursor, including jobs the reviewer cannot act on.

Install the gateway dependencies, set `TEST_DATABASE_URL` to disposable PostgreSQL and run `node tests/load/review_plan.cjs`. The script checks both pages and the charge and refund lookups before and during locking. It prints warm `EXPLAIN (ANALYZE, BUFFERS)` results and drops its private schema.

In one local PostgreSQL 18.6 comparison, both versions used the same 100,000 synthetic transfers. Of 10,000 approved reservations, 59 charges and one refund had failed jobs. The previous join at `7038855` scanned all 10,000 reservations on each query. The new first page did 60 indexed payment lookups and fetched 51 rows to return 50 with a cursor. Each individual review looked up one candidate payment. A refund also needs its original transfer.

| Query | Shared blocks before | Shared blocks after |
| --- | ---: | ---: |
| First page | 10,527 | 410 |
| Final 10 cases | 10,347 | 87 |
| Charge lookup | 249 | 10 |
| Charge recheck under lock | 255 | 16 |
| Refund lookup | 253 | 14 |
| Refund recheck under lock | 259 | 20 |

Counts include shared buffer hits and reads, including repeated visits. Plans depend on data distribution and PostgreSQL statistics. The fixture has no callback history, concurrent writes or network calls to a provider.

## Scaling and monitoring

Compose disables embedded dispatch in the HTTP process. The stream publisher needs Redis and PostgreSQL. Charge workers use PostgreSQL and the selected provider. Neither worker needs a JWT signing secret. Running `npm --prefix gateway start` by itself still starts both polling loops unless `DISPATCH_MODE=external` is set.

```powershell
docker compose up -d --scale stream-publisher=2 --scale charge-worker=3
docker compose ps
docker compose logs --tail=50 stream-publisher charge-worker ledger-service
```

Each replica has six database connections in Compose. Streams claim up to 16 jobs per batch and charges claim four. Allow for all other pools before increasing replicas. Claims use `FOR UPDATE SKIP LOCKED`, three-minute leases and an attempt number to fence stale writes. A stream publication is checked again after five minutes if no durable transition occurred. Worker probes check recent polling and the publisher's Redis readiness. A graceful stop drains current work.

The [wallet contention experiment](verification/wallet-contention.md) runs the same funded workload with one shared sender and six independent senders. It checks each posting, attempts to overspend every balance and runs reconciliation. Use the HTTP percentiles to investigate acceptance delays and the database event intervals to investigate time in the payment pipeline.

Prometheus evaluates the [alert rules](../infra/monitoring/payment-alerts.yml) at `http://127.0.0.1:9090/alerts`. Configure an Alertmanager separately to route notifications.

| Signal | First action |
| --- | --- |
| `PaymentDispatcherUnavailable` | Check [dispatcher readiness](operations.md#dispatcher-readiness) and discovery. No ready replica remains for this job. |
| `PaymentDispatcherReplicaUnhealthy` | Inspect the named replica's last poll and dependency health. Another replica is still ready. |
| `PaymentDispatchDelayed` | Check the [dispatch lane](operations.md#dispatch-lag) in the alert. Inspect the corresponding worker, leases and database connections. |
| `PaymentWorkerDown` | Check fraud and ledger heartbeats, Redis connectivity and worker logs. |
| `PaymentStalled` | Run reconciliation, inspect the last event and check the corresponding consumer group. |
| `PaymentDeliveryFailed` | Inspect dead letters and failed jobs. Find a verified provider receipt and keep unmatched cases reserved. |
| `PaymentChargebackUnfunded` | Open the [chargeback list](operations.md#chargebacks) and recover the amount from the recipient. |
| `PaymentProviderMismatch` | Investigate each [provider exception](operations.md#compare-with-the-provider). |
| `PaymentMonitoringUnavailable` | Check gateway health and access to the database. |

## Upgrade

For an existing v2 database, stop all writers, preserve the queues and take a restorable snapshot. Test on a staging copy first. For v1 start with [migration 002](payment-integrity.md#upgrading-an-existing-database). Use PostgreSQL 15 or newer. Fresh Compose volumes run `scripts/init.sql` (including the journal), then migrations 003, 004 and 005. Run all three migrations manually after the base schema if provisioning without Compose.

For existing volumes apply missing migrations through 005. Run the **old** reconciler against the paused database and check balances against independent records before installing [007](../scripts/migrations/007_journal.sql). Investigate any discrepancies first. The migration trusts the cached USD balances at cutover. It cannot prove that older movements were correct. Optional [006](operations.md#separate-database-logins) can run before or after 007.

```powershell
psql "$env:DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migrations/003_operations.sql
if ($LASTEXITCODE -ne 0) { throw 'Migration 003 failed' }
psql "$env:DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migrations/004_recovery.sql
if ($LASTEXITCODE -ne 0) { throw 'Migration 004 failed' }
psql "$env:DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migrations/005_chargebacks.sql
if ($LASTEXITCODE -ne 0) { throw 'Migration 005 failed' }

# After verifying the old balances, run as schema owner with writers still paused.
psql "$env:DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migrations/007_journal.sql
if ($LASTEXITCODE -ne 0) { throw 'Migration 007 failed' }
npm.cmd --prefix gateway run reconcile
```

Migration 007 locks the source tables and creates a wallet account for each user with a wallet. It pairs each nonzero balance with a debit to external funding. Zero balances need no entry. Historical receipts remain available and are never replayed. The external account marks the completed cutover so rerunning cannot hide later drift. Allow time and disk space for the opening writes. Check the new reconciler, compare wallet totals with the snapshot and resume the upgraded services together only after investigating any differences.

The migrations are transactional and repeatable. Migration 005 adds two tables for [chargebacks and provider exceptions](operations.md#chargebacks). Migration 004 installs the history and transition checks and takes table locks. When it first creates `payment_events`, it adds one `snapshot: true` observation for each existing v2 transfer. Its timestamp is the migration time. Rerunning 004 leaves existing history tables intact, even if empty. It resumes lookups for processing charges and refunds with known provider references and retires stale failed jobs for final outcomes. Unknown creates stay quarantined. Investigate reconciliation output before resuming. Deploy all writers together. Rolling back after new postings requires reconciling the snapshot with intervening provider activity and refunds.

The SQL triggers guard against application mistakes. By default the demo shares a database owner across services. [Separate logins](operations.md#separate-database-logins) are optional. Administrative access can bypass these controls. Protect the database and use only disposable test funds.

If an earlier draft of migration 004 is installed, rerun the updated migration with writers stopped before starting the new gateway. Reconciliation uses the same `valid_transfer_step` SQL function as the payment and refund triggers. Allow time to build the sender and time index on large payment histories.

## PostgreSQL restore drill

An archive can restore balanced wallets yet leave a confirmed payment without a job to settle it. Run reconciliation before resuming workers. The CLI and Operations check the payment ID and event type for each unfinished v2 entry in one database snapshot. The check flags missing jobs immediately, even before the 15-minute stall alert.

| Database state | Required outbox event |
| --- | --- |
| Pending payment | `fraud_check` |
| Approved or processing payment | `charge` |
| Approved or processing refund | `refund` |
| Completed payment or refund awaiting settlement | `settlement` |

Leased work and scheduled retries remain pending. A processed event cannot resume work. A failed event already generates its own finding. If a job is missing, keep writers paused and compare the restored outbox, event history, source records and provider receipts. Resolve the discrepancy before replaying anything. The reconciler never submits a charge or edits a balance.

The CLI and Operations report `payment history mismatch` once per affected transfer. Each v2 timeline must start with `pending` for a payment or `approved` for a refund, unless its first observation is a migration snapshot. Subsequent events must follow valid transitions in sequence order, and the last event must match the ledger. New event inserts must agree with the ledger's current state.

On a mismatch, compare the affected payment ID with the source archive before resuming writers. A valid sequence alone cannot prove completeness. For example, a payment can move directly from `approved` to `completed`, so losing an optional `processing` event can leave a valid sequence. If an installation that previously had history has lost the entire table, restore it from backup before running 004. A missing table looks like a first installation.

### Run the synthetic drill

After [installing the test dependencies](../README.md#testing), set `TEST_DATABASE_URL` to a disposable local PostgreSQL instance with schema creation rights. Use a plain connection URL on `127.0.0.1` or `localhost` without query options. Put matching versions of `pg_dump` and `pg_restore` on your path. Run `npm --prefix gateway run test:restore`. CI uses the PostgreSQL service container's own tools.

1. The [test](../tests/integration/restore.test.cjs) creates a private schema, funds a wallet with $100, settles $12.34 and confirms a $2.34 refund. It discards the refund's settlement message.
2. It dumps only the generated schema to memory. It renames the original, restores the archive in one transaction and compares database rows in both directions, including replay keys, pending jobs and audit history.
3. Inside a transaction it removes the refund job and uses a temporary history copy missing the refund's `completed` event. Reconciliation must report both `missing settlement job` and `payment history mismatch`. The test rolls back the faults, replays the original API requests and checks their saved responses.
4. It advances the restored job's delivery check and delivers the refund twice. The payer must finish with $90 and the merchant with $10. There must be two settlements, one per movement, intact history protections and no reconciliation findings. The test removes both temporary schemas.

The exercise uses a simulated provider, a supplied fraud approval and an in-memory stream substitute. It tests a logical restore on the same server. A real recovery also needs independent backup storage, a tested server rebuild and reconciliation of activity after the snapshot.

## Provider worker crash drill

An approved payment can have a successful provider receipt even when the gateway has no provider ID. Keep the funds reserved. A three-minute lease prevents another worker from claiming the same job immediately. After expiry, a replacement can retry the original request with its original key within the 23-hour create window. Once that window closes, workers quarantine unknown outcomes for review and keep polling known references.

With `TEST_DATABASE_URL` pointing to disposable PostgreSQL and the [test dependencies](../README.md#testing) installed, run this from the repository root.

```powershell
node --test --test-name-pattern="fresh workers recover" tests/integration/recovery.test.cjs
```

The drill starts a charge worker in a child process. An offline provider stores the request and receipt through an independent connection in the test schema. The worker exits immediately after that commit, before it receives the result or releases its lease. The test checks that the money stays reserved and that another dispatcher cannot claim the job early. It advances only the lease deadline, then starts a fresh process to retry the job. The provider checks both the idempotency key and the request fields.

The test repeats the crash on a $2.34 refund of a $12.34 charge. Four provider calls must produce two receipts. Each movement must post exactly once despite duplicate settlement deliveries. The payer finishes with $90, the recipient with $10, and reconciliation must return no findings.

Five consecutive local runs on PostgreSQL 18.6 recovered all ten interrupted operations. As a negative control, changing the key on retry made the test fail when the simulated provider returned a second charge reference.

The fixture supplies fraud approval, substitutes stream transport, and uses the same PostgreSQL server for the provider simulation. It tests process death and recovery across connections. It does not contact Stripe or measure the elapsed lease interval.

## Redis stream loss drill

Deleting a stream also destroys its pending list and consumer groups. A new consumer cannot claim a vanished entry. The publisher keeps the PostgreSQL job pending after a successful Redis write and schedules a check five minutes later. If a payment is still pending fraud review or awaiting settlement, the publisher sends its ID again. Once the payment has moved past that stage, the publisher closes the job.

With the [test dependencies](../README.md#testing), a disposable PostgreSQL database and Redis 7, run the default pipeline from the repository root.

```powershell
$env:TEST_PROVIDER = 'stripe-test'
npm.cmd --prefix gateway run test:pipeline
```

This test replaces the Stripe SDK calls locally. For one $10.01 payment it deletes the randomly named fraud stream after a consumer reads the entry without acknowledging it. It repeats the fault on the settlement stream after the provider reports success.

For each loss, the test checks that the payment has no posting, the original job is pending and the publisher waits for its scheduled check. It advances only that job's due time in the test schema and races two publisher calls. Exactly one must claim the job and restore one delivery. The fraud worker and ledger then consume the restored work. The ledger also recovers a delivery abandoned by another consumer.

The payer's $11,000 balance must show $10,989.99 available while the initial reservation is open. The test requires one charge, one posting, both recovered jobs closed on their next check and a refund that restores the original balances. It ends with reconciliation. This exercises stream deletion with PostgreSQL intact. It does not measure elapsed recovery time or simulate Redis server failover.

Five consecutive local runs passed on Windows with PostgreSQL 18.6, Node 26.13.0 and a fresh fakeredis 2.42.1 server per run. Across ten deleted streams, each publisher race restored one entry. All five runs reconciled without findings. The CI pipeline runs this same drill against Redis 7.

## Repeat the checks

Run the [test commands](../README.md#testing) with disposable services. `tests/integration/recovery.test.cjs` includes reordered signed callbacks, a delayed response across lease takeover, reviewer revocation during lookup, migration from a populated older schema, simultaneous refund requests and duplicate settlement.

The combined failure case creates 24 transfers twice, drops each initial provider reply, discards stream publications and delivers each replacement twice. Its fixed inputs require 16 settlements totaling $9.92, eight declines, no duplicate debit and zero reconciliation findings. The test substitutes the Stripe boundary and stream transport. The separate pipeline suite exercises Redis and the Python fraud process.
