# Fintech Payment Switch

[![CI/CD Pipeline](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/workflows/ci.yml/badge.svg)](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node.js 22](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![Python 3.11](https://img.shields.io/badge/Python-3.11-3776AB?logo=python&logoColor=white)
![PostgreSQL 15](https://img.shields.io/badge/PostgreSQL-15-4169E1?logo=postgresql&logoColor=white)
![Redis 7](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)

An event-driven payment backend built to answer one question: **what happens when a payment request, fraud decision, provider callback or settlement message arrives more than once?**

The Node.js gateway reserves funds, the Python fraud engine scores a payment, and a separate provider worker obtains a test charge. A stream publisher and a Node.js ledger complete the transfer. Redis delivers work at least once. PostgreSQL records the outcome and limits each transfer to one posting. Run USD wallet transfers offline or with Stripe test keys.

**[Try the hosted wallet](https://wallet-sandbox.up.railway.app/)** · [Stripe test results](docs/verification/stripe-test-mode.md) · [Deploy on Kubernetes](docs/cluster.md) · [Load and failover results](docs/verification/cluster.md) · [Follow a trace](docs/tracing.md)

Choose **Open test wallet**, then **Send money**. Select **Sam Rivera** and send $1.25 from the $100 test balance. The hosted sandbox uses real backend services and a simulated payment provider. Refreshing closes the session. Use fictional data only. [Hosting limits and verification](docs/hosted.md)

**Try a failure scenario.** [Pause a worker, replay a request and trace the recovery](docs/recovery.md). The walkthrough also covers cancellation, partial refunds, reviewer access and Prometheus alerts.

## What it demonstrates

| Problem | How this project handles it |
| --- | --- |
| Client retries a POST after a timeout | [Overlapping retries](docs/recovery.md#retrying-a-write-after-a-timeout) on one gateway share a transaction. PostgreSQL commits the user and operation key, reservation and response together. Other replicas replay the stored response. A changed payload returns `409`. |
| Database write succeeds but the queue publish fails | **Transactional outbox.** Events are written to `outbox_events` in the same transaction as the payment, then a dispatcher leases and publishes them. |
| Redis loses a stream after publication | The [stream loss drill](docs/recovery.md#redis-stream-loss-drill) deletes pending fraud and settlement deliveries. The PostgreSQL outbox republishes unfinished work and retires each job once it confirms progress. |
| Funds spent twice while a payment is under review | **Reservations.** Available balance subtracts every open payment. Funds move only at settlement. |
| A worker crashes mid-message | Redis consumer groups recover idle messages with `XAUTOCLAIM`. Only the current owner can acknowledge [fraud](docs/operations.md#fraud-delivery-recovery) or [settlement](docs/operations.md#settlement-recovery-after-redis-interruptions) deliveries and move malformed entries to the dead-letter stream. |
| The same settlement is delivered twice, or concurrently | The ledger locks the payment row, re-reads every financial field from PostgreSQL and inserts one `settlements` row per payment (unique constraint). Stream contents are treated as untrusted hints. |
| A large transfer is split to stay under the fraud threshold | **Hourly send limit.** The fraud worker locks the sender's wallet and totals approved payments before approving another. Parallel workers cannot each approve a part. |
| Two opposing transfers deadlock | Wallets are always locked in `user_id` order. |
| Floating-point money errors | Strict decimal parsing into integer cents at the API boundary; `NUMERIC` in PostgreSQL. |
| Silent ledger drift or missing work after a restore | A read-only **reconciler** rebuilds balances, checks payment and refund histories and verifies each open transfer's next job. The [restore drill](docs/recovery.md#postgresql-restore-drill) detects an incomplete refund timeline even when the wallets balance. |
| A signed webhook arrives before the charge response | A durable inbox deduplicates events and matches the independently bound intent ID and amount. |
| A worker disappears after calling the provider | After the lease expires, a [replacement worker](docs/recovery.md#provider-worker-crash-drill) retries with the original key within the create window. Workers poll known references and send expired unknown outcomes to audited review. |
| A slow provider blocks delivery | Separate, horizontally scalable publishers and charge workers claim disjoint sets of jobs with `SKIP LOCKED`. |
| Multiple refunds arrive at once | The recipient can refund a settled transfer in parts. Row locks enforce the original amount and available funds. Each part has its own settlement. |

The [payment integrity review](docs/payment-integrity.md) records the original defects, the fixes and the evidence for each.

## Try the wallet

![Switch wallet dashboard showing sample balances, cash flow and transaction status](docs/wallet-preview.png)

The [Railway sandbox](https://wallet-sandbox.up.railway.app/) processes guest payments through the gateway, fraud engine and ledger while trial resources last. The separate [GitHub Pages demo](https://lcb2024005-rgb.github.io/fintech-payment-switch/) runs entirely in your browser with sample data and includes an operator walkthrough.

Or open [gateway/public/index.html](gateway/public/index.html) locally in a browser for a **demo wallet**. The sample data and transfers stay in that tab and reset on reload. This view works without Docker, Node or a network connection.

For a **gateway-backed wallet**, follow [Quick start](#quick-start) and open [the local gateway](http://127.0.0.1:3000/). Sign in as `alice@fintech.test` with `password123` after seeding, or register a new account and use **Add money** in development. The gateway serves the frontend directly from `gateway/public`. No separate build or CORS configuration is needed.

1. Open a second tab as Bob and copy his **Account ID** from the balance card. Payments use the user ID, which differs from the wallet ID.
2. In Alice's tab, select **Send money**, paste Bob's ID, enter a USD amount and review the details. **Recipients** lets you label IDs for the current session.
3. Watch the receipt update through settlement. If confirmation times out, **Retry** on that same screen reuses the request key. After leaving or reloading the screen, check history before starting another transfer.

Cash flow includes completed top-ups and settled transfers by posting date in UTC. Transaction rows show local creation times. Session tokens and recipient labels live in browser memory and clear on sign-out or reload. The simulator and Stripe test mode both use test funds.

## Operations and refunds

Open **Operations** in the local demo to explore disputes, fraud review, failed transfers, worker alerts, the activity log and ledger reconciliation. In the connected app, operators need an explicit database grant. Everyone starts with ordinary wallet access. See [setup, roles and alert response](docs/operations.md).

![Operator queues with consumer status and a delayed payment alert](docs/operations-preview.png)

From a settled payment receipt, the recipient can issue a full or partial refund. The sender can open one dispute for the outstanding amount. An independent operator can reject it or approve a refund of the remaining amount. Each return creates its own reservation, provider job and reversing settlement. The original payment stays settled.

## Architecture

```mermaid
flowchart LR
  A[Client] -->|POST /payments| B[API gateway]
  B --> C[(PostgreSQL<br/>reservation + outbox)]
  C --> D[Stream publisher]
  D -->|fraud:transactions| E[Python fraud engine]
  E -->|blocked| F[Release reservation]
  E -->|approved| G[Charge worker]
  G --> H[Simulator or Stripe test]
  H -->|declined| F
  H -->|succeeded| I[Settlement outbox]
  I --> P[Stream publisher]
  P -->|ledger:settlements| J[Ledger service]
  J --> K[One atomic debit and credit]
  H -->|no reference after 23h| Q[Reviewer queue]
  Q -->|read existing intent| H
  B -->|refund reservation| G
```

PostgreSQL is the source of truth for the payment, the fraud decision, the provider reference and the settlement. Redis carries only a payment ID. Consumers load the amount and accounts from the database, so a forged or replayed stream message cannot redirect funds. The ledger service is the only code that posts a transfer between wallets.

| API status | Meaning | Effect on funds |
| --- | --- | --- |
| `pending` | Waiting for fraud review | Reserved from available funds |
| `approved` | Waiting for provider submission or retry | Reserved |
| `processing` | Provider intent still open | Reserved |
| `settling` | Provider confirmed payment or refund | Reserved until posting |
| `settled` | Both wallets and the settlement record committed | Posted once |
| `canceled` | Sender canceled before fraud approval | Reservation released |
| `blocked` or `failed` | Fraud rejection or confirmed provider failure | Reservation released |

The initial `201` response acknowledges acceptance. Poll the payment resource to see the outcome. Top-ups are separate simulated funding operations and use `completed`.

## Tech stack

| Layer | Technology |
| --- | --- |
| API gateway | Node.js 22, Express 4, `pg`, `ioredis`, JWT (HS256) with rotating single-use refresh tokens, bcrypt, Helmet |
| Fraud engine | Python 3.11, FastAPI, XGBoost + Isolation Forest (rule-based fallback when no model is trained), `redis-py` async |
| Ledger service | Node.js 22, Redis Streams consumer group, PostgreSQL transactions |
| Data | PostgreSQL 15, Redis 7 (AOF on, `noeviction`) |
| Payments | Built-in simulator or Stripe test mode with signed webhooks |
| Operations | Docker Compose, Prometheus metrics, Redis-backed sliding-window rate limiting |
| CI/CD | GitHub Actions: ESLint, Ruff, Bandit, unit + integration + pipeline tests, image publish to GHCR |

## Quick start

Requires Docker, Node.js 22.15 or later and PowerShell (commands translate directly to bash). Keep the sample credentials on your own machine.

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
docker compose up --build -d
docker compose ps
npm.cmd ci --prefix gateway
$env:DATABASE_URL = 'postgresql://gateway_user:gateway_secret_password@127.0.0.1:5432/payments_db'
npm.cmd --prefix gateway run seed
```

The stack defaults to `PAYMENT_PROVIDER=simulated`, so no Stripe account is needed. The seed creates `alice`, `bob` and `charlie` (`@fintech.test`, password `password123`), each with one recorded $10,000 opening credit, and skips users that already exist.

Send $10.01 from Alice to Bob:

```powershell
$api = 'http://127.0.0.1:3000/api/v1'
function Get-DemoLogin([string]$name) {
  $body = @{email="$name@fintech.test"; password='password123'} | ConvertTo-Json
  Invoke-RestMethod "$api/auth/login" -Method Post -ContentType 'application/json' -Body $body
}
$alice = Get-DemoLogin 'alice'
$bob = Get-DemoLogin 'bob'
$headers = @{Authorization="Bearer $($alice.token)"; 'Idempotency-Key'=[guid]::NewGuid().ToString()}
$body = @{recipientId=$bob.user.id; amount='10.01'; currency='USD'; description='Invoice #42'} | ConvertTo-Json
$created = Invoke-RestMethod "$api/payments" -Method Post -Headers $headers -ContentType 'application/json' -Body $body
$created.payment
Invoke-RestMethod "$api/payments/$($created.payment.id)" -Headers $headers | Select-Object -ExpandProperty payment
Invoke-RestMethod "$api/wallets/$($alice.user.id)" -Headers $headers | Select-Object -ExpandProperty wallet
npm.cmd --prefix gateway run reconcile
```

Repeat the GET until the status is `settled`; Alice then has $9,989.99. Things to try:

- Re-send the POST with the same headers and body: you get the same payment ID back.
- Re-send it with the same key but a different amount: `409 Conflict`.
- Run `npm.cmd --prefix gateway run reconcile` at any point: it exits `0` when every balance matches its history.

Run `Remove-Item Env:DATABASE_URL` before further Compose commands so the containers keep using the `postgres` service name.

## API

If a payment returns `503` with code `DATABASE_UNAVAILABLE`, wait for `Retry-After` and [retry the same request](docs/recovery.md#during-database-failover). Reuse the original idempotency key. A database connection can drop after the payment commits.

All routes begin with `/api/v1`. Send the login token as `Authorization: Bearer <token>`. A payment takes a recipient **user UUID**, an optional description (up to 500 characters) and a USD amount from $0.50 to $999,999.99. Send amounts as decimal strings for exact cents. Idempotency keys are 1–255 printable non-space ASCII characters; the prefix `v2:` is reserved.

| Method and path | Purpose |
| --- | --- |
| POST `/auth/register`, `/auth/login` | Email and password authentication (rate-limited) |
| POST `/auth/refresh` | Rotate a single-use refresh token |
| POST `/auth/logout` | Revoke a refresh token. Issued access tokens stay valid until they expire (15 minutes by default). |
| POST `/payments` | Create a reservation; requires `Idempotency-Key` |
| POST `/payments/:id/cancel` | Sender cancels a pending payment with `Idempotency-Key` |
| GET `/payments/:id/events` | Ordered lifecycle for either participant |
| GET `/wallets/:id/statement?limit=20&before=<paymentId>` | Posted debits and credits as exact decimal strings. Omit the cursor for the first page. |
| GET `/reviews`, POST `/reviews/:jobId/verify` | [Authorized reviewers](docs/recovery.md#provider-review) verify unresolved test charges and refunds |
| GET `/payments/:id`, `/payments?limit=20&offset=0` | View your payments. Optional list filters are `direction` (sent, received, topup, refund) and `status` (posted, open, unsuccessful). Both default to all. |
| POST `/payments/:id/refunds`, `/payments/:id/disputes` | Return funds as the recipient or open a case as the sender. Requires an idempotency key. |
| GET `/admin/summary`, `/admin/cases`, `/admin/reconciliation` | Operator queues, consumer health and read-only ledger checks. |
| POST `/admin/payments/:id/review`, `/admin/payments/:id/decision` | Record a review or resolve a dispute. Requires operator access and an idempotency key. |
| GET `/wallets/me/cash-flow` | Daily incoming and outgoing USD totals for the signed-in user over the last 30 UTC dates. Days without movement are omitted. |
| GET `/wallets/:id` | Posted and available balance for your own user or wallet ID |
| POST `/wallets/:id/topup` | Simulated funding up to $100,000 (development and test only); requires `Idempotency-Key` |
| POST `/webhooks/stripe` | Raw, signed Stripe test webhook |

| Service | Port | Endpoints |
| --- | --- | --- |
| Gateway | 3000 | `/health`, `/metrics` |
| Ledger service | 3001 | `/health` |
| Fraud engine | 8000 | `/health`, `/metrics`, `/score` (read-only preview), `/docs` (OpenAPI) |
| Prometheus | 9090 | Scrapes gateway and fraud engine and evaluates [payment alerts](infra/monitoring/payment-alerts.yml) |

Compose publishes every port on `127.0.0.1` only. The Nginx file in `infra/nginx` is an optional example outside the default stack.

## Configuration

- **Stripe test mode** uses `PAYMENT_PROVIDER=stripe-test`, a private sandbox secret (`sk_test_` or `rkcs_test_`) and the webhook signing secret in your untracked `.env`. Forward test webhooks to `/api/v1/webhooks/stripe`. The adapter uses Stripe's test card. Never use this project for live funds.
- **Simulator:** `simulated` works in development and test only. Each payment records its provider, and a worker refuses to switch providers for outstanding work.
- **Fraud scoring:** without trained artifacts the engine uses demo rules and reports `degraded` health. `FALLBACK_THRESHOLD=0.55` (rules) and `FRAUD_THRESHOLD=0.85` (model) are independent and uncalibrated. Automatic IP blocking (`AUTO_BLOCK_IP`) is off by default because many customers can share an address.
- **Hourly send limit** — `HOURLY_SEND_LIMIT=10000` blocks a payment when it would push multiple transfers above $10,000 in a [rolling hour](docs/recovery.md#hourly-limits-for-delayed-payments). The worker checks payment creation times even when messages arrive out of order. A single payment is judged by scoring alone. The payment records `blockReason` as `hourly_limit` or `fraud_score`. Set the limit to `0` to disable it.
- **Training:** from `ai-engine/`, run `python -m src.model.train` on synthetic data, then rebuild the image. Artifacts are git-ignored. Load only trusted joblib files. Synthetic scores say nothing about real-world precision or recall.

## Testing

| Layer | Command | Needs |
| --- | --- | --- |
| Gateway unit tests (Jest) | `npm --prefix gateway test` | nothing |
| Ledger tests (`node:test`) | `npm --prefix ledger-service test` | Set `TEST_REDIS_URL` for the Redis 7 delivery tests. Other tests run offline. |
| Fraud engine tests (pytest) | `python -m pytest ai-engine/tests -q` | Set `TEST_DATABASE_URL` for hourly decisions and `TEST_REDIS_URL` for stream delivery. Other tests run offline. |
| [Hourly limit query plans](docs/recovery.md#hourly-limits-for-delayed-payments) | `python ai-engine/measure_hourly_limit.py` | Disposable PostgreSQL via `TEST_DATABASE_URL` |
| [Fraud decision database benchmark](docs/recovery.md#fraud-decision-database-benchmark) | `python ai-engine/measure_decision.py` | Disposable PostgreSQL via `TEST_DATABASE_URL` |
| PostgreSQL integration | `npm --prefix gateway run test:integration` | PostgreSQL |
| [PostgreSQL restore drill](docs/recovery.md#postgresql-restore-drill) | `npm --prefix gateway run test:restore` | Disposable local PostgreSQL, matching `pg_dump` and `pg_restore` |
| [Full reconciliation benchmark](docs/recovery.md#full-reconciliation-benchmark) | `node tests/load/reconciliation_plan.cjs` | Disposable PostgreSQL via `TEST_DATABASE_URL` |
| [Wallet statement query plans](docs/recovery.md#wallet-statement-pagination) | `node tests/load/statement_plan.cjs` | Disposable PostgreSQL via `TEST_DATABASE_URL` |
| [Provider review query plans](docs/recovery.md#provider-review-query-plans) | `node tests/load/review_plan.cjs` | Disposable PostgreSQL via `TEST_DATABASE_URL` |
| End-to-end pipeline | `npm --prefix gateway run test:pipeline` | PostgreSQL, Redis 7, Python |

The integration suite covers failure recovery, refund races, reviewer authorization, migration, contested funds and reconciliation. The pipeline test starts the Python worker, gateway HTTP app and ledger consumer against PostgreSQL and Redis. The Stripe call is stubbed. A second simulated run starts a publisher and two independent charge workers, settles a refund and verifies the hourly limit across concurrent transfers. The tests use randomly named schemas and streams in a disposable database.

```powershell
npm.cmd ci --prefix gateway
npm.cmd ci --prefix ledger-service
python -m pip install -r ai-engine/requirements.txt pytest
npm.cmd --prefix gateway run lint
npm.cmd --prefix ledger-service run lint
npm.cmd --prefix gateway test
$env:TEST_DATABASE_URL = 'postgresql://gateway_user:gateway_secret_password@127.0.0.1:5432/payments_db'
$env:TEST_REDIS_URL = 'redis://127.0.0.1:6379'
npm.cmd --prefix ledger-service test
python -m pytest ai-engine/tests -q
npm.cmd --prefix gateway run test:integration
npm.cmd --prefix gateway run test:restore
npm.cmd --prefix gateway run test:pipeline
$env:TEST_PROVIDER = 'simulated'
npm.cmd --prefix gateway run test:pipeline
Remove-Item Env:TEST_PROVIDER
```

### Stripe sandbox

All seven checks [passed against Stripe's test API](docs/verification/stripe-test-mode.md). Use a disposable `TEST_DATABASE_URL` and set `STRIPE_SECRET_KEY` in the untracked `.env`. The test accepts a standard `sk_test_` secret or a temporary `rkcs_test_` key from a [claimable sandbox](https://docs.stripe.com/cli/sandbox). Keep credentials and claim links private.

```powershell
# Optional. Forward a real test event to the loopback gateway during the lost reply test.
$env:STRIPE_CLI = (Get-Command stripe).Source
$env:REPORT = Join-Path $env:TEMP 'stripe-test-mode.md'
node tests/stripe/test_mode.cjs
```

The check covers a successful charge, a lost response and retry, a decline, partial and delayed refunds, event replay and ledger reconciliation. The replay uses a fetched event with a local signature. When `STRIPE_CLI` is set, the test also requires a forwarded callback to reach the inbox before the retry. The script supplies fraud approval and Redis delivery. Allow several minutes for the asynchronous refund. A report is written only after success.

After the [manual verification workflow](.github/workflows/stripe-sandbox.yml) lands on `main`, configure `STRIPE_TEST_SECRET_KEY` as an environment secret for `stripe-sandbox`. Run **Stripe sandbox verification** from `main`. Only the successful summary is published. Keep test keys out of the hosted guest wallet.

### Simulated pipeline

Python must be available as `python` or through the `PYTHON` environment variable. The simulated pipeline includes a [wallet contention test](docs/verification/wallet-contention.md) that measures HTTP acceptance and settlement separately. Six clients share one balance in one scenario and use independent wallets in the other. The optional `k6 run tests/load/payment_stress_test.js` script measures acceptance throughput on a local simulated stack. Check settlement lag and run the reconciler after the queue drains.

## Verification

In [three 8,192-payment Kubernetes runs](docs/verification/cluster.md), all payments settled, each of 64 replays per run returned the original ID, and reconciliation found zero issues. Ready gateways rose from two to five. All three runs detected a new PostgreSQL primary after 13 seconds. HTTP acceptance exceeded 190 payments per second in each burst, while the 95th percentile time to settlement was 29.2–44.8 seconds. These baseline runs used sequential fraud consumers, a simulated provider and three nodes on a single CI runner.

The current drill also [retries one payment during primary replacement](docs/cluster.md#client-retries-during-primary-replacement). It checks the entire original response and reports the longest gap between successful replies separately from the time Kubernetes takes to report a new primary.

An [experiment with three concurrent deliveries per fraud worker](docs/verification/cluster.md#where-the-time-went) reached a settlement p95 of 45.8 seconds. It did not demonstrate a speedup. Concurrency above one remains opt-in. The cause was later found in the [decision query and wallet locks](docs/verification/cluster.md#why-the-fraud-queue-fell-behind). At 200 payments per second on one laptop, the fix reduced settlement p95 from 3.1–8.5 s to 0.9–1.1 s. The Kubernetes drill has not been repeated yet.

### Earlier local measurements

Measured locally on Windows with Docker Desktop, PostgreSQL 15 and Redis 7, using simulated payments and the fallback fraud rules. Runs started from commit `46257197` plus the fixes described in the [verification report](docs/verification/windows-verification-report.md).

| Check | Observed result |
| --- | --- |
| Payment integrity | 36,718 accepted payments matched 36,718 settlements across 13 qualifying k6 runs |
| Failure recovery | 7 injected failures. All 4,017 accepted payments settled; the other 178 attempts created no payment |
| Concurrency | 16 integration cases repeated for 20 rounds, with no PostgreSQL deadlocks |
| Steady load | 8,998 of 8,998 payments settled across three five-minute runs at 10/s. HTTP p95 was 18.8-24.2 ms |
| Spike | 1,500 payments accepted during 30 seconds at 50/s |
| One-hour soak | 18,000 payments settled at 5/s. HTTP p95 was 17.19 ms and settlement p95 was 1.50 s |

These runs show behavior at the tested rates, not maximum capacity. Stripe was stubbed. The fraud engine image then had 51 high-severity package findings. It has since moved from Debian to Wolfi: on 2026-12-29 Trivy 0.77.0 reported no findings for any of the three service images. CI now fails on fixable high or critical findings. Trivy reads package metadata, so it does not inspect native libraries bundled inside Python wheels. The [evidence archive](docs/verification/windows-evidence.zip) holds the raw receipts, including failed and excluded runs.

## Project layout

```text
gateway/          Express API: auth, payments, wallets, webhooks, outbox dispatcher, charge jobs
ai-engine/        FastAPI fraud engine and Redis Streams worker (XGBoost + Isolation Forest)
ledger-service/   Settlement consumer: the only code that moves money between wallets
scripts/          Schema (init.sql), migrations, seed and read-only reconciler
tests/            Cross-service integration, pipeline and k6 load tests
infra/            Kubernetes, Railway and Prometheus config, database logins and an optional Nginx example
docs/             Payment integrity review and upgrade notes
```

## Upgrading an existing database

Stop all writers and apply [003_operations.sql](scripts/migrations/003_operations.sql) [004_recovery.sql](scripts/migrations/004_recovery.sql) and [005_chargebacks.sql](scripts/migrations/005_chargebacks.sql), in that order, to an existing v2 database. Fresh Compose volumes run these automatically. Read the [upgrade steps](docs/recovery.md#upgrade) before switching versions. For older installations, read the [migration and incident notes](docs/payment-integrity.md#upgrading-an-existing-database) and [operations guide](docs/operations.md).

## Limitations

This sandbox uses test funds. Disputes are internal wallet cases. [Issuer chargebacks](docs/operations.md#chargebacks) hold and return funds, but the project does not submit evidence or cover a recipient who has spent the money. Partial captures, multiple currencies and external paging integrations are outside its scope. [Per-service database logins](docs/operations.md#separate-database-logins) are optional in Compose and absent from the Kubernetes and Railway examples. Handling real money would also need licensing, a PCI assessment, identity checks, an independent security review and fraud models trained on real data. The [verification report](#verification) covers earlier throughput and recovery tests. The [integrity review](docs/payment-integrity.md#operating-limits-and-next-priorities) lists the next priorities.

## License

[MIT](LICENSE)
