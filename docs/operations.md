# Payment operations

## Start or upgrade

A fresh Compose volume runs the base schema with the [journal](payment-integrity.md#double-entry-ledger), migration 003 for operations, migration 004 for recovery and migration 005 for chargebacks. For an existing v2 database, follow the [upgrade steps](recovery.md#upgrade) through 007. Keep writers stopped and verify the old balances before 007. Earlier versions require [the integrity migration](payment-integrity.md#upgrading-an-existing-database) first. Test the upgrade against a copy.

With the default local Compose settings and PostgreSQL running, use these PowerShell commands from the repository root. Clear any host-only `DATABASE_URL` override before Compose commands.

```powershell
docker compose stop gateway ai-engine ledger-service stream-publisher charge-worker
Get-Content -Raw scripts/migrations/003_operations.sql | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U gateway_user -d payments_db
if ($LASTEXITCODE -ne 0) { throw 'Migration 003 failed' }
Get-Content -Raw scripts/migrations/004_recovery.sql | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U gateway_user -d payments_db
if ($LASTEXITCODE -ne 0) { throw 'Migration 004 failed' }
Get-Content -Raw scripts/migrations/005_chargebacks.sql | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U gateway_user -d payments_db
if ($LASTEXITCODE -ne 0) { throw 'Migration 005 failed' }

# Only after verifying existing balances against the old ledger
Get-Content -Raw scripts/migrations/007_journal.sql | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U gateway_user -d payments_db
if ($LASTEXITCODE -ne 0) { throw 'Migration 007 failed' }
```

In a separate host shell, set `DATABASE_URL` to the local database on 127.0.0.1 port 5432 and run `npm --prefix gateway run reconcile` with the updated gateway dependencies installed. Investigate findings and check unresolved [provider reviews](recovery.md#provider-review). Then run `docker compose up --build -d` in the original shell. Do not mix old and new consumers. If a rollback is needed, stop the writers, preserve the new entries and reconcile provider outcomes before restoring any snapshot.

## Grant access

Register a dedicated operator account and verify its **Account ID** from the profile. An existing database administrator can run the following SQL with the verified UUID. Change `true` to `false` to revoke. No demo password grants this permission.

```sql
UPDATE users SET is_operator=true
WHERE id='<verified-account-uuid>' AND is_active
RETURNING id,email,is_operator;
```

Reopen **Overview** to update navigation. The gateway reads the role on every authenticated request. Permission to verify provider receipts is a separate [reviewer grant](recovery.md#provider-review). The two parties to a transaction cannot record its review or decide its dispute. There is no browser endpoint to promote a user. For a UI-only walkthrough, open `gateway/public/index.html` locally. Its operations tab simulates a separate reviewer with sample data.

## Payment lifecycle

- Recipients open a settled payment and choose **Issue refund**. Each return can be as small as $0.01. The original payment is locked while summing previous returns. Outstanding and posted refunds count toward the cap.
- Senders can open one dispute per settled payment with a remaining balance. A refund in progress must finish first. Opening a case records the request without reserving money. Direct refunds pause while a dispute is open.
- An operator records a reason to approve or reject. Approval reserves the remaining amount in the recipient's wallet. Insufficient available funds leave the case open. Rejection leaves the balance unchanged. The activity log retains decisions, actor IDs and linked return IDs.
- The dispatcher submits a refund against the original provider intent. A stable key protects retries. Responses must match the amount, currency, intent and refund metadata. A pending provider ID is polled. A confirmed failure releases the hold and reopens an approved dispute. An unclear outcome retains the hold. Stripe jobs older than 23 hours without a provider reference are quarantined for investigation. Jobs with a reference keep polling, because reading a result cannot repeat it.
- Provider success queues the ledger. The ledger independently checks the original settlement, reversed identities and cumulative cap. Its transaction posts one debit, one credit and one new settlement. The original payment remains settled. Review the separate refund receipt to check posting.
- These cases are wallet disputes between two users. A card issuer's claim is a [chargeback](#chargebacks) and follows a separate path. Stripe support uses the [test refund API](https://docs.stripe.com/api/refunds/create). Test doubles cover CI. No live credentials are supported.

## API

Use the gateway prefix `/api/v1` and a bearer token. Each write needs a fresh `Idempotency-Key` and a nonblank `reason` up to 500 characters. Reuse that key with the same payment, operation and body only to recover the original response.

| Request | Additional fields or behavior |
| --- | --- |
| POST `/payments/:id/refunds` | The recipient supplies `amount` and `reason`. A 202 means reserved. Poll the returned refund ID. The amount-only shortcut is available only in simulation and returns 201 after simulated confirmation. |
| POST `/payments/:id/disputes` | Original sender opens the dispute. |
| GET `/admin/summary` | Outstanding counts, alerts and worker heartbeat status. |
| GET `/admin/cases?queue=disputes&offset=0` | Select disputes, blocked, failed, stalled or activity. The first 20 entries form a page. A 21st indicates another page. |
| POST `/admin/payments/:id/review` | Acknowledge a blocked or failed entry once. This cannot replay payments, release reservations or change a fraud decision. |
| POST `/admin/payments/:id/decision` | Set `decision` to `approved` or `rejected`. Approval includes a refund ID. |
| GET `/admin/cases` fields | `blockReason` is `fraud_score` or `hourly_limit` for payments blocked by this version. Earlier blocks omit it. |
| GET `/admin/chargebacks` | Open chargebacks first, with the hold, evidence deadline and any funding problem. Up to 100. |
| GET `/admin/provider-exceptions` | Unresolved [differences from provider records](#compare-with-the-provider). Up to 100. |
| POST `/admin/provider-exceptions/:id/resolve` | Send `note` instead of `reason`. Closes one difference once. A party to the payment cannot resolve it. Never moves money. |
| GET `/admin/reconciliation` | Run the same read-only checks as the CLI, including [missing dispatch jobs](recovery.md#postgresql-restore-drill). Returns a count and up to 100 findings. |

## Alerts and response

The Operations tab refreshes every 15 seconds while visible. [Prometheus alerts](http://127.0.0.1:9090/alerts) run independently. No external notification destination is configured. To page on-call staff, connect an Alertmanager receiver in your environment.

| Condition | Response |
| --- | --- |
| Worker heartbeat missing for 45 seconds | Inspect the indicated consumer and Redis. A busy HTTP server alone cannot set a heartbeat. A healthy replica covers its stream. Prometheus fires after a further minute. |
| Dispatcher unavailable for 30 seconds | Check [individual dispatch replicas](#dispatcher-readiness) in Prometheus, including when the queue is idle. |
| Transfer or refund outstanding over 15 minutes | Check the stalled queue, provider and outbox. Compare the existing provider reference before taking action. |
| Dispatch over 60 seconds late for two minutes | Check the [dispatch lane](#dispatch-lag) in the alert and inspect the affected worker. |
| Redis stream entry over 30 seconds old for one minute | Check the [consumer backlog](#consumer-backlog) even when the worker heartbeat is current. |
| Quarantined jobs or dead letters | Inspect durable evidence and resolve the cause before any replay. Recording a review leaves the alert active. |
| Chargeback amount not held for five minutes | The recipient has spent the money, or earlier refunds used up the payment. See [chargebacks](#chargebacks). |
| Provider records differ for five minutes | Investigate each [provider exception](#compare-with-the-provider) and record the resolution. |
| Redis or a scrape target unavailable | Restore connectivity and confirm the heartbeat and collection timestamps recover. |

## Chargebacks

A card issuer can take money back weeks after both wallets were posted. Subscribe the Stripe webhook to `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`, `refund.updated` and `refund.failed`.

1. A signed notice opens one case for the original payment. Repeated notices only bring the next check forward.
2. The charge worker reads the dispute from Stripe and holds its amount in the recipient's wallet. The hold is a refund entry, so the refund cap and available balance apply to it.
3. The worker reads the case every hour, or sooner after a notice. If the issuer finds for the payer, the ledger posts the return once. If the recipient wins, the hold is released.

The notice never decides the outcome. If the recipient has already spent the money, the case stays open with `insufficient_funds`, an alert fires and the worker retries every five minutes. `exceeds_remaining` means earlier refunds leave too little of the payment to cover the claim. The project does not submit evidence, charge dispute fees or advance platform funds. Inquiries that have not moved money are ignored.

## Compare with the provider

The ledger can balance perfectly and still disagree with Stripe. Run this check daily with the gateway's environment:

```powershell
node scripts/reconcile_provider.js 48
```

It reads charges, refunds and disputes created in the last 48 hours and looks up every transfer posted here in that period. It opens any chargeback whose webhook was lost. It exits `0` when everything matches, `1` when it finds a difference and `2` when it cannot finish.

| Finding | Meaning |
| --- | --- |
| `charged_but_not_paid` | Stripe took the money, but the payment failed, was blocked or was canceled here. |
| `duplicate_charge` | A second successful charge or refund exists for one entry. |
| `missing_at_provider` | This ledger posted a transfer that Stripe does not report as successful. |
| `refund_failed_after_posting` | The bank returned a refund after both wallets were posted. |
| `amount_mismatch`, `not_recorded`, `unknown_payment` | The amounts differ, a result is over an hour late, or the payment ID does not exist here. |

Each difference is saved once and raises an alert until an operator records a resolution. The check never changes a balance. Tests replace the Stripe client. Chargebacks and this check have not been run against Stripe's API yet.

## Separate database logins

By default all services share one database user. [Migration 006](../scripts/migrations/006_service_roles.sql) gives each service only the writes it makes:

| Service | Cannot |
| --- | --- |
| Gateway and charge worker | Insert a settlement, mark a payment settled without one, change an amount, or grant operator or reviewer access |
| Fraud engine | Read or change a wallet, or read accounts, password hashes and sessions |
| Ledger | Change a fraud score or amount, or read user profiles, password hashes and sessions |

The gateway and ledger can read the `journal_postings` view. No service role can write journal tables directly. Triggers run with the schema owner's rights and a fixed schema search path. Keep schema creation rights restricted to trusted administrators. The gateway and ledger still update cached balances, which reconciliation checks against the journal.

For a new Compose volume, set `GATEWAY_DB_PASSWORD`, `FRAUD_DB_PASSWORD` and `LEDGER_DB_PASSWORD` in `.env` to different URL-safe values:

```powershell
docker compose -f docker-compose.yml -f compose.roles.yml up --build -d
```

On an existing database, apply migration 006 as the owner, create three logins as [service-logins.sql](../infra/postgres/service-logins.sql) does, and then start the services with the override. Run migrations, the seed and the reconcilers as the owner. The gateway can still add simulated top-ups, so this does not protect against a compromised gateway funding a wallet. The Kubernetes and Railway examples still use one application user.

## Dispatch lag

The Operations banner flags each queue when its oldest pending job is more than 60 seconds overdue. Prometheus fires `PaymentDispatchDelayed` if the same queue stays over that threshold for two minutes. The alert clears separately for each queue.

| Alert label | Work that is late | First checks |
| --- | --- | --- |
| `lane="charges"` | Charges and refunds | Check `charge-worker` health, database access and provider timeouts. Verify provider references before taking any manual action. |
| `lane="streams"` | Fraud checks and settlement publications | Check `stream-publisher` health, database access and Redis writes. Check consumer heartbeats separately. |

`GET /api/v1/admin/summary` returns both ages in `health.dispatchLagSeconds`. The matching gauge is `payment_outbox_lane_oldest_due_seconds`. The existing `health.lag` and `payment_outbox_oldest_due_seconds` still report the larger age. A future lease or scheduled retry does not count toward lag. An idle queue reports zero even if the worker is offline, so use the worker health probe to check liveness.

<details>
<summary>Checking query cost on a busy outbox</summary>

The [snapshot query](../gateway/src/services/operations.js) takes the first due row in each queue using the same filters as the workers. On a local PostgreSQL 18.6 database with 100,000 synthetic jobs, both probes used index-only scans. The table shows shared buffer hits plus reads from `EXPLAIN (ANALYZE, BUFFERS)` for each scan.

| Pending jobs | `due_provider_jobs` | `due_publications` |
| --- | ---: | ---: |
| 2,000 refunds and 8,000 settlement publications | 3 | 3 |
| Immediately after marking all refunds processed | 2,005 | 3 |
| After vacuum with index cleanup | 2 | 3 |

The empty provider queue still had obsolete index entries to visit after the bulk update. Check dead tuples and autovacuum activity when a scrape slows down after a backlog clears. These counts depend on the data layout and cleanup timing.

To repeat the workload, use a fresh disposable schema through migration 004 with workers stopped. Generate rows numbered 1 to 100,000, using a refund for every fifth row and a settlement for the rest. Set the first 90,000 to processed and the remainder to pending. Use empty JSON payloads and set each due time to `now() - (n % 1000) * interval '1 second'`. Analyze the table before the first two plans. For the third, run `VACUUM (ANALYZE, INDEX_CLEANUP ON) outbox_events` on the disposable table.

</details>

## Dispatcher readiness

A charge can stall while its three-minute lease keeps it out of the overdue queue. Each dispatcher serves `/health` and `/metrics` from the same readiness check. A worker must have polled PostgreSQL successfully in the last 120 seconds. Stream publishers must also have a ready Redis connection. A long provider call can therefore make the worker unready before another replica can claim its job. The original lease and retry key remain in force.

Compose keeps port 3010 inside the container network. Prometheus refreshes DNS records for `charge-worker` and `stream-publisher` every 15 seconds to scrape each address. Outside Compose the probe defaults to loopback when `WORKER_PROBE_PORT` is set. Adapt the scrape targets and alerts for installations that run only embedded dispatch.

1. Check [Prometheus targets](http://127.0.0.1:9090/targets) for the job and instance. A failed scrape points to the process or network. A successful scrape with `payment_dispatcher_ready` at zero points to a stale poll or disconnected Redis. A missing gauge also counts as unavailable.
2. `PaymentDispatcherReplicaUnhealthy` warns when a replica is unavailable for 30 seconds while another in the same job is ready. Inspect that instance's logs, database pool and dependency timeouts.
3. `PaymentDispatcherUnavailable` fires after 30 seconds with no ready replica, including when discovery returns no targets. Check `docker compose ps`, worker logs and DNS. Restore capacity and verify that `payment_dispatcher_available` returns to one. Let the worker retry a leased charge with its original key.

Scaling down removes a target from discovery. The rules cannot detect a missing replica count while a healthy replica remains. A ready poll loop also cannot prove a provider accepted a payment. Check dispatch lag and reconciliation separately.

## Consumer backlog

An active consumer can fall behind even when every publication runs on time. In the [8,192-transfer drill](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/runs/53092572429/job/164407271076), the average fraud delivery waited 30.65 seconds between publication and handling. The average model or rules evaluation took 0.114 ms. Decision histograms only update when work finishes.

`GET /api/v1/admin/summary` reports `health.streamBacklog.fraud` and `health.streamBacklog.ledger`. Each contains `entries` and `oldestSeconds`. Operations displays a warning as soon as either oldest entry exceeds 30 seconds. Prometheus exposes `payment_stream_entries` and `payment_stream_oldest_seconds` with a fixed `worker` label. The `PaymentStreamBacklog` warning requires a full minute above 30 seconds. It combines scrapes of the same stream across gateway instances.

Each stream has one consumer group. Workers acknowledge and delete finalized entries together. Both unread and in-flight messages count, including entries waiting for a retry. Each probe reads the length, at most one entry and the Redis clock atomically. Only the count and age leave Redis. Missing or drained streams report zeros. A read error returns `null` for that queue, emits non-numeric gauges and drops `payment_redis_up` to zero. Check the other queue and heartbeats separately.

1. Compare depth with age. A growing count and age suggest insufficient consumption. High age with a shrinking count can indicate a single stuck or repeatedly reclaimed entry. Check the consumer group's pending count and worker logs.
2. For fraud, compare [queue and decision time](#fraud-decision-latency). For the ledger, check database availability and [delivery recovery](#settlement-recovery-after-redis-interruptions). Verify that age drops and entries drain before clearing an incident.
3. The stream ID gives the age of this publication. Republication starts a new clock, a future ID reports zero until the clock catches up, and loss of the stream removes the measurement. Keep checking dispatch lag, open reservations and reconciliation. Never delete or acknowledge entries to silence an alert.

## Fraud decision latency

The fraud worker exposes `ai_fraud_stage_seconds` on its internal Prometheus endpoint. Each delivery that commits an approval or a block contributes one observation per measured stage. A stale or duplicate delivery contributes none. The HTTP preview has a separate `ai_scoring_duration_seconds` histogram. Only the five fixed stage names are labels.

| Stage | Interval | When it grows |
| --- | --- | --- |
| `publication` | Ledger entry creation to the Redis stream ID timestamp | Check the acceptance transaction, outbox retries and publisher availability. |
| `queue` | Redis publication to the start of handling that message | Check stream backlog, claimed deliveries, consumer health and messages ahead in a batch. |
| `lookup` | Reading the canonical pending transaction | Check connection pool waits and database latency. |
| `scoring` | Evaluating the rules or model | Check CPU contention and model latency. |
| `commit` | Persisting the decision and any charge job | Check waits for the sender's advisory lock, the rolling hourly limit query and synchronous replication. |

Payments decided together share one lookup and one commit. Each of them reports the full shared time, so do not add these values across payments.

For a rolling p95 by stage across workers, use the following PromQL expression. Histogram quantiles are estimates. Compare the distributions separately.

```promql
histogram_quantile(0.95, sum by (le, stage) (rate(ai_fraud_stage_seconds_bucket[5m])))
```

The first two stages compare PostgreSQL, Redis and worker wall clocks at millisecond resolution. Missing or reversed timestamps increment `ai_fraud_timing_skipped_total` and exclude both intervals. Positive clock skew can still bias them. Republication moves the boundary to the stream ID that led to the decision. The final three stages use a monotonic clock and remain measurable during clock skew. Broker acknowledgement happens afterward. During a total stall no decisions finish, so also check queue depth and [dispatcher readiness](#dispatcher-readiness).

## Fraud delivery recovery

After 60 seconds idle, a fraud delivery can move to a new consumer. Each running worker needs a distinct consumer name. The default combines hostname and process ID. A Redis script checks the current owner in the pending list before counting a failure, acknowledging success or sending a message to `fraud:dlq`. A late reply from the original worker cannot remove a replacement's delivery. PostgreSQL separately guards the payment decision by updating only pending payments.

By default, three retries are allowed. The fourth processing failure moves that stream entry to the dead-letter queue. Retry counters expire after an hour without a recorded retry. If the dead-letter write fails, the entry stays pending with its previous counter. A lost acknowledgment reply does not count as a scoring failure. The script runs on the single Redis server used by this project and requires the source, counter and dead-letter keys on the same server.

When `payment_dead_letters` rises, check the fraud and settlement queues separately. Inspect `XRANGE fraud:dlq - + COUNT 10` and `XPENDING fraud:transactions fraud-detection-group` using the configured stream and group names. Fraud entries include the source message ID, failure count, a canonical payment UUID when available and one reason code.

| Reason | Where to look |
| --- | --- |
| `invalid_payment_id` | Check the publisher for missing or malformed IDs. The rejected value is omitted. |
| `payment_lookup_failed` | Check database availability and the stored payment inputs. |
| `scoring_failed` | Check model loading and scoring dependencies. |
| `decision_failed` | Check the payment timeline and the database transaction that records the decision. |

Recover the dependency and check the durable fraud job before intervening. The publisher checks a pending payment again five minutes after publication and may create a new stream ID with a fresh retry budget. Multiple dead letters can therefore describe one payment. Never replay a dead-letter record as a payment instruction.

Run `python -m pytest ai-engine/tests/test_fraud_delivery.py -q` with `TEST_REDIS_URL` set to disposable Redis 7 to exercise ownership changes, a broken dead-letter destination and repeated delivery.

## Settlement recovery after Redis interruptions

The ledger checks for pending messages idle for at least 60 seconds before reading new ones. A replacement worker can claim a delivery left by a crashed consumer. It checks the PostgreSQL payment row under lock before moving funds. A duplicate for an already settled payment is acknowledged without posting again.

Each ledger process registers a distinct consumer name, including when two workers run on one host. After the database transaction, one Redis script checks the current owner, acknowledges the entry and removes it from the single-group stream. If the entry has changed hands or the group has been recreated and has yet to read it, the old worker leaves it alone. The replacement can safely read the committed result from PostgreSQL.

An invalid payment ID goes to `ledger:settlements:dlq` with the source message ID and a fixed error. A failed dead-letter write leaves the entry pending. A database failure on a valid payment also leaves it pending for recovery. Inspect `XPENDING ledger:settlements settlement-group` and `XRANGE ledger:settlements:dlq - + COUNT 10`, substituting configured names as needed. Investigate malformed IDs at the publisher. Both stream keys must be on the same Redis server.

If the settlement group disappears, the worker recreates it from the beginning of the surviving stream. It resets its pending scan and retries a lost group creation reply. The ledger health endpoint reports degraded while the group is being rebuilt. After [complete stream loss](recovery.md#redis-stream-loss-drill), check the payment's pending outbox job and its `next_attempt_at`. The publisher rechecks unfinished settlements five minutes after the previous publication. A future retry can be waiting even when queue lag is zero.

During recovery, check the ledger heartbeat, the pending count for the settlement group and the payment timeline. Leave pending messages in place for recovery. Run reconciliation after the backlog drains.

To reproduce the worker handoff, set `TEST_REDIS_URL` to disposable Redis 7 and run `node --test ledger-service/tests/delivery.test.js`. These tests simulate the database result while changing Redis ownership, recreating a group during a commit and breaking the dead-letter destination. The full pipeline below exercises actual PostgreSQL postings.

## Verification

Run the unit, integration and pipeline commands in the [README](../README.md#testing) against disposable services. The default pipeline uses an offline Stripe double. It ages one unacknowledged delivery to 65 seconds, waits for another consumer to settle it, then removes the test group and injects a duplicate in the same Redis transaction. It checks that the worker drains pending messages, keeps a single posting and can settle the refund. Run the pipeline again with `TEST_PROVIDER=simulated` to exercise independent dispatchers. With Chrome installed and the same disposable test URLs set, the following extra checks cover the browser and alert rules.

```powershell
npm.cmd install --prefix tests/browser --no-save --ignore-scripts playwright-core@1.66.1
node tests/browser/operations.cjs
promtool check config infra/monitoring/prometheus.yml
promtool test rules infra/monitoring/alerts.test.yml
```
