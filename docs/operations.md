# Payment operations

## Start or upgrade

A fresh Compose volume runs the base schema, migration 003 for operations and migration 004 for recovery. For an existing v2 database, take a restorable backup, stop all writers and apply both migrations in that order. Earlier versions require [the integrity migration](payment-integrity.md#upgrading-an-existing-database) first. Test the upgrade against a copy. The migration can be run again. It adds the operator flag, case and activity tables, refund references and indexes.

With the default local Compose settings and PostgreSQL running, use these PowerShell commands from the repository root. Clear any host-only `DATABASE_URL` override before Compose commands.

```powershell
docker compose stop gateway ai-engine ledger-service stream-publisher charge-worker
Get-Content -Raw scripts/migrations/003_operations.sql | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U gateway_user -d payments_db
if ($LASTEXITCODE -ne 0) { throw 'Migration 003 failed' }
Get-Content -Raw scripts/migrations/004_recovery.sql | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U gateway_user -d payments_db
if ($LASTEXITCODE -ne 0) { throw 'Migration 004 failed' }
docker compose up --build -d
```

Run reconciliation and check unresolved [provider reviews](recovery.md#provider-review). Do not mix old and new consumers. Older workers cannot post refunds. If a rollback is needed, stop the writers, preserve the new entries and reconcile provider outcomes before restoring any snapshot.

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
- Cases here cover wallet disputes only. They do not manage bank chargebacks. Stripe support uses the [test refund API](https://docs.stripe.com/api/refunds/create). Test doubles cover CI. No live credentials are supported.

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
| GET `/admin/reconciliation` | Run the same read-only snapshot as the CLI. Returns a count and up to 100 findings. |

## Alerts and response

The Operations tab refreshes every 15 seconds while visible. [Prometheus alerts](http://127.0.0.1:9090/alerts) run independently. No external notification destination is configured. To page on-call staff, connect an Alertmanager receiver in your environment.

| Condition | Response |
| --- | --- |
| Worker heartbeat missing for 45 seconds | Inspect the indicated consumer and Redis. A busy HTTP server alone cannot set a heartbeat. A healthy replica covers its stream. Prometheus fires after a further minute. |
| Transfer or refund outstanding over 15 minutes | Check the stalled queue, provider and outbox. Compare the existing provider reference before taking action. |
| Dispatch over 60 seconds late for two minutes | Inspect the gateway dispatcher, database and queue depth. |
| Quarantined jobs or dead letters | Inspect durable evidence and resolve the cause before any replay. Recording a review leaves the alert active. |
| Redis or a scrape target unavailable | Restore connectivity and confirm the heartbeat and collection timestamps recover. |

## Settlement recovery after Redis interruptions

The ledger checks for pending messages idle for at least 60 seconds before reading new ones. A replacement worker can claim a delivery left by a crashed consumer. It checks the PostgreSQL payment row under lock before moving funds. A duplicate for an already settled payment is acknowledged without posting again.

If the settlement group disappears, the worker recreates it from the beginning of the surviving stream. It resets its pending scan and retries a lost group creation reply. The ledger health endpoint reports degraded while the group is being rebuilt. An empty stream after Redis data loss requires the PostgreSQL outbox to republish unfinished settlements on its next check, normally within five minutes of the previous publication.

During recovery, check the ledger heartbeat, the pending count for the settlement group and the payment timeline. Leave pending messages in place for recovery. Run reconciliation after the backlog drains.

## Verification

Run the unit, integration and pipeline commands in the [README](../README.md#testing) against disposable services. The default pipeline uses an offline Stripe double. It ages one unacknowledged delivery to 65 seconds, waits for another consumer to settle it, then removes the test group and injects a duplicate in the same Redis transaction. It checks that the worker drains pending messages, keeps a single posting and can settle the refund. Run the pipeline again with `TEST_PROVIDER=simulated` to exercise independent dispatchers. With Chrome installed and the same disposable test URLs set, the following extra checks cover the browser and alert rules.

```powershell
npm.cmd install --prefix tests/browser --no-save --ignore-scripts playwright-core@1.66.1
node tests/browser/operations.cjs
promtool check config infra/monitoring/prometheus.yml
promtool test rules infra/monitoring/alerts.test.yml
```
