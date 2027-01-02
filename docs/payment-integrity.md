# Payment integrity review

Reviewed against main commit `f5b388c280f11297c452a0cb760c6d7eb049bef4`. The largest issue was who could move funds. The original gateway posted both wallet changes before fraud review, then the settlement worker could post them again. A system-wide balance check could still look perfectly balanced.

## Evidence and changes

| Priority | Original behavior | Correction and evidence |
| --- | --- | --- |
| Critical | Starting with $100 and $0, accepting $10 produced $90 and $10, one provider call and a completed response before review. | Acceptance now records a reservation and one fraud job. The same case leaves balances at $100 and $0 and makes zero provider calls. |
| Critical | The original settlement function changed a blocked payment to settled. It trusted the Redis amount and recipient. | The ledger locks the payment and reads all financial fields from PostgreSQL. Only a confirmed v2 payment can post. Ten simultaneous deliveries with forged transfer fields posted exactly $1.23 to the intended payee. |
| Critical | Two workers could see no settlement, then both attempt to post. Wallet locks depended on transfer direction. | Unique constraints protect payment, intent and settlement IDs. Consistent wallet locking and one transaction protect both balances. A test sent 32 opposing payments and settled each twice. $50 and $50 finished at $50.16 and $49.84. |
| High | Seven of eight concurrent retries returned 500 in the baseline run. Keys were global and responses were written after the transfer committed. | Key claims, ledger writes, response and outbox commit together. Eight requests returned 201 with one payment ID. Keys are scoped to the actor and operation. A changed payload returns 409. |
| High | A failed provider request could still produce a success message and a fraud job. Webhooks could overwrite terminal states. | Approved payments use a stable provider key. Ambiguous failures keep the reservation. Bound intent ID, amount, currency, metadata, status and signature checks prevent stale or unrelated posting. |
| High | The worker acknowledged failures and read only new stream messages. Redis eviction could discard jobs. | The fraud decision and charge job commit together. Workers reclaim idle messages. The dispatcher leases due jobs without holding locks during network I/O and rechecks durable progress after Redis publication. |
| High | Rules could score at most 0.75 against a threshold of 0.85. The $10,000 boundary failed the original Python test. Public scoring could write IP bans. | The demo threshold is independently configurable. Rules identify themselves, and the HTTP preview has no blocking side effects. Automated IP blocking is opt-in for the internal worker. |
| High | Registration used separate writes. Refresh tokens used a read followed by an unconditional revoke. Existing tokens retained access for disabled accounts. | Account creation, wallet creation and initial refresh token are atomic. A conditional update rotates a refresh token once. A concurrent refresh test produced one success and three rejections. |
| High | Both reconciliation sums came from identical queries. The scripts could not reliably resolve dependencies from the root. | The read-only reconciler rebuilds each balance from opening credits and actual settlements. It detected two offsetting $1 errors. Script dependencies resolve through the gateway package. |
| Medium | `1garbage` was accepted as $1. Fractional cents, invalid IDs and negative pagination had inconsistent outcomes. | Strict USD handling uses integer cents at the JS boundary and exact PostgreSQL numerics. Invalid input is rejected before a payment is reserved. |

## Reproduction record

The tests use synthetic accounts and no live money. Commands are in the [README](../README.md#verification).

| Check | Local result |
| --- | --- |
| Gateway Jest tests | 31 passed |
| Python model, schema and worker tests | 21 passed |
| PostgreSQL integration tests | 16 passed, including rollback, webhook signatures, contested funds, duplicate settlement, authentication and reconciliation |
| Cross-service pipeline | Passed with the Python consumer, Node HTTP app and ledger consumer, PostgreSQL 18 and a Redis protocol emulator. The Stripe SDK call was stubbed. The simulated adapter was also exercised. |
| Bootstrap, migration and seed | Repeated setup and migration succeeded. Running the seed twice produced three accounts totaling $30,000 and reconciliation found no errors. |
| Model smoke test | Trained and reloaded Isolation Forest and XGBoost on generated data. The artifacts stay outside source control. |
| Tooling | Clean Node installs, gateway lint, Compose configuration validation, workflow YAML parsing and Python compilation passed. Both Node runtime audits reported zero findings at review time. |

These checks do not measure sustained throughput or predict real fraud losses. Docker execution, the hosted CI workflow, native Redis 7, external Stripe test calls, the Nginx example, k6 and recovery from a real process or machine failure still require verification. The full gateway audit reported 22 moderate development dependency entries propagated from a glob advisory. The production-only audit excludes those tools. A separate Python dependency audit remains outstanding.

A later local campaign covered Docker execution, Redis 7, k6 load, container failures and the Python dependency audit. See the [verification report](verification/windows-verification-report.md).

## Double-entry ledger

Each USD wallet has one row in `ledger_accounts`. A separate account with no user represents simulated external funds. A completed top-up or a settlement creates one `journal_entries` row keyed by its unique payment ID. A refund has its own ID. PostgreSQL inserts two signed `postings` in the same transaction. Negative amounts debit an account and positive amounts credit it.

| Event | Debit | Credit | Payer balance | Merchant balance |
| --- | --- | --- | ---: | ---: |
| Fund an empty wallet | External −$20.00 | Payer +$20.00 | $20.00 | $0.00 |
| Settle a $12.34 payment | Payer −$12.34 | Merchant +$12.34 | $7.66 | $12.34 |
| Settle a $2.34 refund | Merchant −$2.34 | Payer +$2.34 | $10.00 | $10.00 |

The primary key allows one positive and one negative posting per entry. A deferred constraint trigger checks at commit that both exist, use different accounts and sum to zero. PostgreSQL rejects updates, deletes and truncation. Corrections need new entries. The payment lifecycle in `ledger_entries` can still change status.

The ledger locks payment rows and then wallets in ID order. A statement trigger journals the entire settlement batch. The worker sums its postings per wallet and updates each cached balance once. A failed debit rolls back the whole batch. Duplicate delivery finds the transfer already settled. Full and partial refunds and lost chargebacks reverse the direction. Holds and won chargebacks move no posted money. Guest funding uses the normal top-up endpoint. The local seed creates each funded wallet and its completed top-up in one statement.

`npm --prefix gateway run reconcile` sums stored postings per wallet, including opening credits, and compares them with `wallets.balance` in a single read-only snapshot. An offsetting error in two wallets produces two findings. The older `account_postings` view still projects historical receipts. Adding it to the journal would double-count money.

## Upgrading an existing database

1. Stop old writers and consumers, preserve the old queues and take a restorable snapshot. Use a staging copy first. Never mix old and new workers.
2. Inspect duplicate payment and provider identifiers with the following read-only checks. A duplicate blocks the unique index migration. Trace it to its original request, provider receipt and wallet history before any correction.
3. Run `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migrations/002_payment_integrity.sql` in a POSIX shell against the staging copy. Use `$env:DATABASE_URL` in PowerShell. The migration is transactional. New installations use the schema in `scripts/init.sql`.
4. Follow the [v2 upgrade steps](recovery.md#upgrade) through migration 007. Check old balances before creating openings. Reconciliation exits 0 for a clean result, 1 for flagged data and 2 for a query failure. It shows at most 100 examples.
5. Move all services and dispatch workers together after review. Keep the old deployment stopped. Verify one accepted, one blocked and one replayed test payment. Roll back using the tested snapshot procedure if needed, accounting for any provider activity since the snapshot.

```sql
SELECT payment_id, count(*) FROM ledger_entries GROUP BY payment_id HAVING count(*) > 1;
SELECT payment_id, count(*) FROM settlements GROUP BY payment_id HAVING count(*) > 1;
SELECT stripe_payment_intent_id, count(*) FROM ledger_entries
WHERE stripe_payment_intent_id IS NOT NULL GROUP BY stripe_payment_intent_id HAVING count(*) > 1;
SELECT status, count(*), sum(amount) FROM ledger_entries
WHERE type = 'payment' AND metadata->>'flow' IS DISTINCT FROM 'v2' GROUP BY status;
```

**There is no safe blanket repair for old transfers.** Legacy transactions may have posted once, twice or been reversed. The new workers exclude them and refuse to replay old unscoped keys. Never assign a v2 marker to an old payment to force settlement.

## Operating limits and next priorities

1. **Handle exceptions explicitly.** The gateway quarantines charge and refund jobs that have no provider reference after 23 hours. Investigate provider evidence before any retry or release. Pending transfers retain funds until resolved. The [operations dashboard](operations.md) includes review queues, a decision log, internal disputes, refunds and reconciliation. [Issuer chargebacks](operations.md#chargebacks) hold and return funds automatically. Partial captures and customer authentication challenges still require separate handling.
2. **Prove recovery.** Run the CI pipeline on PostgreSQL 15 and Redis 7, then interrupt workers after a provider reply and before acknowledgment. Restore a backup and reconcile. Alert on failed jobs, dead letters, worker health, reservation age and `payment_outbox_oldest_due_seconds`. A rising queue can hide behind fast HTTP acceptance.
3. **Measure scaling.** Use separate measurements for acceptance and time to settlement. Test one busy wallet and many independent wallets. PostgreSQL serializes contenders on a shared wallet. Increase workers against measured connection and provider budgets. A slow provider can delay a batch. Scale the charge workers and stream publishers independently. Archive completed outbox rows and define retention for replay keys before sustained traffic.
4. **Secure the deployment.** Rotate demo secrets, restrict database and Redis access, enable [per-service database logins](operations.md#separate-database-logins), apply TLS and pin trusted proxy ranges. Use dedicated Redis streams with one consumer group per queue. Acknowledged entries are removed. Enforce provider-backed funding and independently reviewed [provider reconciliation](operations.md#compare-with-the-provider) before considering live funds.
5. **Evaluate fraud quality.** Synthetic training is useful for testing the pipeline. Use consented, labeled data, a time-based holdout and cost-sensitive threshold calibration before presenting precision, recall or false-positive rates. A high score or shared IP address alone is insufficient evidence for a real customer ban.
