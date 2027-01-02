# Fintech Payment Switch

[![CI/CD Pipeline](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/workflows/ci.yml/badge.svg)](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node.js 22](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![Python 3.11](https://img.shields.io/badge/Python-3.11-3776AB?logo=python&logoColor=white)
![PostgreSQL 15](https://img.shields.io/badge/PostgreSQL-15-4169E1?logo=postgresql&logoColor=white)
![Redis 7](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)

An event-driven USD payment backend built so every payment settles **at most once**, even when requests, fraud checks, provider callbacks or queue messages arrive more than once or a service crashes mid-flight. The Node.js gateway reserves funds in PostgreSQL, the Python fraud engine scores the payment, a charge worker calls the simulator or Stripe test API, and a separate ledger service posts a balanced debit and credit once in a [double-entry journal](docs/payment-integrity.md#double-entry-ledger).

**[Try the hosted wallet](https://wallet-sandbox.up.railway.app/)** · [Browser-only demo](https://lcb2024005-rgb.github.io/fintech-payment-switch/) · [Detailed reference](docs/reference.md) · [Operations & recovery walkthrough](docs/recovery.md)

*Open the hosted wallet, click **Open test wallet**, select **Sam Rivera**, and send $1.25 from the $100 test balance (simulated provider, fictional data only; [hosting limits](docs/hosted.md)).*

![Wallet dashboard with sample balances, cash flow and transaction status](docs/wallet-preview.png)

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

PostgreSQL is the source of truth; Redis Streams carry only payment IDs, so replayed or forged messages cannot redirect funds. Full status meanings, API routes and configuration notes live in [docs/reference.md](docs/reference.md).

## Strongest measured results

| Area | Result | Evidence |
| --- | --- | --- |
| **Scale & integrity (Kubernetes)** | **8,192 / 8,192** simulated payments settled in each of three 3-node k3d runs with 64 exact retries/run and **0 reconciliation issues**. Gateways scaled 2 → 5; HTTP acceptance hit 192.26–216.99/s (settlement p95: 29.2–44.8 s with sequential fraud consumers; a later laptop fix cut 200/s p95 from 3.1–8.5 s to 0.9–1.1 s, not yet re-run on k3d). | [Cluster drills](docs/verification/cluster.md) |
| **Failover & recovery** | New PostgreSQL primary detected in **13 s** across three cluster runs. In run `53101796063`, **27/31** retrying client requests returned the exact original HTTP 201 (longest gap 2.586 s, 0 timeouts/network errors). Locally, **7 injected failures** settled all **4,017 / 4,017** accepted payments. | [Retrying client probe](docs/verification/cluster.md#what-a-retrying-client-saw) · [Failure report](docs/verification/windows-verification-report.md) |
| **Stripe test API & 1h soak** | **7 / 7** checks passed against Stripe's test API, including a lost-reply webhook race and a delayed async refund (126.4 s). Separately, a local 1-hour soak settled **18,000 / 18,000** payments at 5/s (HTTP p95 17.19 ms, settlement p95 1.498 s). | [Stripe test results](docs/verification/stripe-test-mode.md) · [Soak report](docs/verification/windows-verification-report.md#ac-powered-soak-on-the-final-gateway) |

> **Full capacity test — pending:** Maximum sustained rate has **not** been measured yet. Smoke runs only verify the harness and are not capacity numbers. After this PR merges, trigger **Actions → Capacity test** (`.github/workflows/capacity.yml`, `mode: full`) on GitHub, or run `node tests/load/capacity.cjs --mode=full --docker-stats --prometheus-url=http://127.0.0.1:9090` on a disposable local stack, then record the resulting table here.

## Quick start

Requires Docker, Node.js 22.15+ and PowerShell (or equivalent bash commands).

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
docker compose up --build -d
npm.cmd ci --prefix gateway
$env:DATABASE_URL = 'postgresql://gateway_user:gateway_secret_password@127.0.0.1:5432/payments_db'
npm.cmd --prefix gateway run seed
```

Open [http://127.0.0.1:3000/](http://127.0.0.1:3000/) and sign in as `alice@fintech.test` / `password123` (seeded with $10,000 test balance), send a payment to Bob, and run `npm.cmd --prefix gateway run reconcile` (exits `0` when every balance matches its history). To clear the host override before running more Compose commands, run `Remove-Item Env:DATABASE_URL`.

**Optional Grafana dashboard** (localhost only, no default password):

```powershell
$env:GRAFANA_ADMIN_PASSWORD = '<choose-a-password>'
docker compose --profile grafana up -d grafana
```

Open [http://127.0.0.1:3002/](http://127.0.0.1:3002/) for request rate and latency, payments by state, queue age per stage, settlement time, failures and active alerts.

## Testing

Core checks run offline or against disposable local PostgreSQL and Redis 7 instances. See [docs/reference.md#full-test-suite](docs/reference.md#full-test-suite) for query-plan benchmarks, Stripe sandbox tests and the capacity test options.

```powershell
npm.cmd ci --prefix gateway
npm.cmd ci --prefix ledger-service
python -m pip install -r ai-engine/requirements.txt pytest
npm.cmd --prefix gateway run lint
npm.cmd --prefix ledger-service run lint
npm.cmd --prefix gateway test
node --test tests/load/fraud.test.cjs tests/load/promotion.test.cjs tests/load/capacity.test.cjs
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

## Verification

- **Kubernetes bursts & failover:** Three 8,192-payment runs on a single CI runner's 3-node k3d cluster settled every payment with zero reconciliation issues and 13 s primary-change detection; see [docs/verification/cluster.md](docs/verification/cluster.md).
- **Stripe test mode:** All seven checks passed against Stripe's test API with test funds; see [docs/verification/stripe-test-mode.md](docs/verification/stripe-test-mode.md).
- **Wallet contention:** 1,200 / 1,200 funded requests settled across ten runs comparing shared vs independent sender wallets; see [docs/verification/wallet-contention.md](docs/verification/wallet-contention.md).
- **Earlier local campaign:** 36,718 accepted payments matched 36,718 settlements across 13 qualifying k6 runs, plus a 1-hour soak at 5/s and 7 injected failures. Raw receipts live in [docs/verification/windows-evidence.zip](docs/verification/windows-evidence.zip) and the summary table is in [docs/reference.md#earlier-local-measurements](docs/reference.md#earlier-local-measurements).
- **Capacity test (stepped ramp):** Harness and manual GitHub Actions workflow are ready; full capacity run is pending after merge (see placeholder above).

## Project layout

```text
gateway/          Express API: auth, payments, wallets, webhooks, outbox dispatcher, charge jobs
ai-engine/        FastAPI fraud engine and Redis Streams worker (XGBoost + Isolation Forest)
ledger-service/   Settlement consumer: the only code that moves money between wallets
scripts/          Schema (init.sql), migrations, seed and read-only reconciler
tests/            Cross-service integration, pipeline, capacity and k6 load tests
infra/            Kubernetes, Railway, Prometheus, Grafana provisioning, database logins, Nginx example
docs/             Reference, payment integrity review, recovery walkthroughs and verification evidence
```

## Limitations

This sandbox uses test funds. Disputes are internal wallet cases. [Issuer chargebacks](docs/operations.md#chargebacks) hold and return funds, but the project does not submit evidence or cover a recipient who has spent the money. Partial captures, multiple currencies and external paging integrations are outside its scope. [Per-service database logins](docs/operations.md#separate-database-logins) are optional in Compose and absent from the Kubernetes and Railway examples. Handling real money would also need licensing, a PCI assessment, identity checks, an independent security review and fraud models trained on real data. Earlier load runs show behavior at the tested rates, not maximum capacity. See [docs/payment-integrity.md#operating-limits-and-next-priorities](docs/payment-integrity.md#operating-limits-and-next-priorities) for next priorities.

## License

[MIT](LICENSE)
