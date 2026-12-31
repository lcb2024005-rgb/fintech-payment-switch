# Recovering a payment

A successful HTTP request commits a reservation and a durable job. Settlement happens later. Read the ordered events to find the last committed step. The same history captures changes from the gateway, the Python worker and the ledger.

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

- The API accepts a positive amount with up to two decimal places. One cent is the smallest refund. The original recipient is the only authorized caller. The payment fixes both wallets and USD currency.
- The gateway locks the original, locks wallets in user ID order and rechecks both limits. All accepted portions count toward the cap, including those waiting for settlement. Insufficient funds or excess amounts return `422`. A payment in the wrong state or a Stripe payment returns `409`.
- Each successful write has a durable key scoped to its user and operation. Reuse that key to retry the same URL and body. A different original payment with that key returns `409`.
- `GET /wallets/:id/statement` returns signed decimal strings. Pass the last response's `next` value as `before` for the next page. The query orders by posting timestamp and payment ID. Pending reservations are visible on the balance endpoint.
- To cancel before approval, send `POST /payments/:id/cancel` as the sender with a new idempotency key. The cancellation and the fraud decision compete for the same row. A later cancellation receives `409`. Only the winner can change the state.

The `account_postings` view projects two signed legs per settlement. Every top-up debits a clearing account with a null user ID. The independent reconciler reads the original top-ups and settlements, checks wallet totals and validates refund direction, caps and reservations.

## Provider review

The 23-hour limit is a local safeguard for Stripe test **creates**. Every attempt uses `payment:<internal UUID>` as its provider request key. A bound intent can be retrieved past that limit. An unknown outcome remains reserved. A failed charge job is the review case.

1. A database administrator grants a separate active account access by inserting its user UUID into `payment_reviewers(user_id)`. No public endpoint grants this permission. Removing the row revokes access. Neither participant can review their own transfer.
2. With that account's Bearer token, call `GET /api/v1/reviews`. Pages contain at most 50 rows. Pass `next` as `?after=`. The response includes the job ID, payment ID, amount and up to five signed callback references. A reference is a lead for investigation.
3. Check the test provider's record. Call `POST /api/v1/reviews/:jobId/verify` with `{"intentId":"pi_..."}`. The gateway retrieves that intent from the configured Stripe test account. There is no endpoint to force success, release funds by hand or submit a new charge.
4. Verification checks the reference, test mode, internal payment UUID, currency, original amount and received amount. A success queues settlement. A zero-received cancellation releases the reservation. The gateway rechecks reviewer access and the payment under lock after the network call.
5. A mismatched or unfinished intent returns `409`. An unavailable lookup returns `503`. Both preserve the reservation and record the attempt. An already closed, inaccessible or missing case returns `404`. Concurrent successful reviews can resolve a case once.

A signed final webhook is reduced to event ID, payment and intent IDs, cents, outcome and receipt time. It cannot establish the initial binding. If it arrives early, the binding transaction checks the inbox for an exact match. Two conflicting early outcomes leave the worker polling. Neither the raw webhook nor a client secret goes into the inbox.

## Scaling and monitoring

Compose disables embedded dispatch in the HTTP process. The stream publisher needs Redis and PostgreSQL. Charge workers use PostgreSQL and the selected provider. Neither worker needs a JWT signing secret. Running `npm --prefix gateway start` by itself still starts both polling loops unless `DISPATCH_MODE=external` is set.

```powershell
docker compose up -d --scale stream-publisher=2 --scale charge-worker=3
docker compose ps
docker compose logs --tail=50 stream-publisher charge-worker ledger-service
```

Each replica has six database connections in Compose. Streams claim up to 16 jobs per batch and charges claim four. Allow for all other pools before increasing replicas. Claims use `FOR UPDATE SKIP LOCKED`, three-minute leases and an attempt number to fence stale writes. A stream publication is checked again after five minutes if no durable transition occurred. Worker probes check recent polling and the publisher's Redis readiness. A graceful stop drains current work.

Prometheus evaluates the [alert rules](../infra/monitoring/payment-alerts.yml) at `http://127.0.0.1:9090/alerts`. Configure an Alertmanager separately to route notifications.

| Signal | First action |
| --- | --- |
| `PaymentDispatchOverdue` | Inspect worker probes, expired leases and database connections. |
| `StalledWalletReservation` | Run reconciliation, inspect the last event and check the corresponding consumer group. |
| `PaymentReviewRequired` | Find a verified provider receipt. Leave unmatched cases reserved. |
| `PaymentMetricsUnavailable` | Check gateway health and access to the database. |

## Upgrade

For an existing v2 database, stop all writers, preserve the queues and take a restorable snapshot. Test on a staging copy first. For v1 start with [migration 002](payment-integrity.md#upgrading-an-existing-database). Fresh installs include both migrations in `scripts/init.sql`.

```powershell
psql "$env:DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migrations/003_recovery.sql
npm.cmd --prefix gateway run reconcile
```

Migration 003 runs in a transaction and can be repeated. It takes table locks. It adds a single `snapshot: true` observation for existing v2 states. Its timestamp is the migration time. It requeues lookups for bound processing intents and retires stale failed jobs for final payments. Unknown creates stay quarantined. Investigate reconciliation output before resuming. Deploy all writers together. Rolling back after new postings requires reconciling the snapshot with intervening provider activity and refunds.

The SQL triggers guard against application mistakes. The demo shares a database owner across services. Administrative access can bypass these controls. Protect the database and use only disposable test funds.

## Repeat the checks

Run the [test commands](../README.md#testing) with disposable services. `tests/integration/recovery.test.cjs` includes reordered signed callbacks, a delayed response across lease takeover, reviewer revocation during lookup, migration from a populated older schema, simultaneous refund requests and duplicate settlement.

The combined failure case creates 24 transfers twice, drops each initial provider reply, discards stream publications and delivers each replacement twice. Its fixed inputs require 16 settlements totaling $9.92, eight declines, no duplicate debit and zero reconciliation findings. The test substitutes the Stripe boundary and stream transport. The separate pipeline suite exercises Redis and the Python fraud process.
