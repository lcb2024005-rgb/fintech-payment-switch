# Hosted guest wallet

[Open the Railway wallet](https://wallet-sandbox.up.railway.app/). Choose **Open test wallet**, select **Send money**, pick **Sam Rivera** and send **$1.25**. The first balance is $100.00. A settled receipt should leave $98.75. Use only fictional data. No payment details are required.

Each visit creates a sender and a recipient with random credentials at `example.test`. The session and saved contact live in browser memory. Refreshing loses access to the guest account. The database keeps transaction history after the tab closes. Avoid putting private information into a note. There is no account recovery or retention guarantee.

## What runs where

| Service | Railway deployment | Reachability |
| --- | --- | --- |
| Wallet | Gateway image with embedded stream and charge dispatchers | HTTPS on the generated domain |
| Fraud | Python worker with fallback scoring rules | Private network |
| Ledger | Node settlement consumer | Private network |
| Database | PostgreSQL 17 with a dedicated data volume | Private network |
| Cache | Password-protected Redis 7, ephemeral storage | Private network |

This small trial deployment has one instance per service. Its uptime depends on resource limits and [trial credit](https://docs.railway.com/pricing/free-plan#how-does-the-trial-work). The [GitHub Pages walkthrough](https://lcb2024005-rgb.github.io/fintech-payment-switch/) works independently and uses sample data. Replication, autoscaling and failover are exercised on a separate [Kubernetes cluster](cluster.md). Stripe verification runs in an isolated test environment.

## Deployment notes

1. Use an empty project. Build the [PostgreSQL image](../infra/railway/postgres.Dockerfile) from the repository root and mount a fresh volume at `/var/lib/postgresql/data`. Set `PGDATA=/var/lib/postgresql/data/pgdata`, `POSTGRES_DB=payments` and distinct strong random secrets for `POSTGRES_PASSWORD` and `APP_PASSWORD`. The [initializer](../infra/railway/initialize.sql) creates the application role `switch_app` and installs the schema only on first boot. Apply migrations separately to existing data.
2. Run Redis 7 with a separate random password, snapshots disabled, a 96 MiB memory ceiling and `noeviction`. Do not publish a TCP proxy for either datastore. An empty Redis restart can interrupt throttling and worker delivery until the outbox recovers.
3. Build from the three service directories `gateway`, `ai-engine` and `ledger-service`. Supply each service with `DATABASE_URL` for the private database as `switch_app` and authenticated `REDIS_URL` using private DNS and deployment variable references. Use URL-safe secret material. Keep the PostgreSQL administrator password out of these services.
4. Run the fraud worker using one Uvicorn process on port 8000. The ledger listens on 3001. Use the gateway on port 3000 with the following settings and a separate random `JWT_SECRET` of at least 32 characters.

```dotenv
PUBLIC_SANDBOX=true
NODE_ENV=test
PAYMENT_PROVIDER=simulated
DISPATCH_MODE=embedded
DB_POOL_SIZE=8
RATE_LIMIT_MAX_REQUESTS=20
LOG_LEVEL=warn
PORT=3000
```

5. Leave all Stripe variables unset. Confirm `/health` reports a simulated provider, then attach a public domain to the gateway only. Guest mode disables metrics, operator, review and webhook routes and rejects real email domains. The gateway limits POST requests and authentication. Behind an untrusted proxy, visitors can share a throttle budget. Do not trust arbitrary forwarded headers.

## Verify a release

Run once per release with Node.js 22.15 or newer. Both checks create disposable users and leave an audit trail. The browser check uses an isolated Chrome session.

```bash
node tests/integration/public-smoke.cjs https://wallet-sandbox.up.railway.app
npm install --prefix tests/browser --no-save --ignore-scripts playwright-core@1.66.1
node tests/browser/hosted.cjs https://wallet-sandbox.up.railway.app
```

The [API check](../tests/integration/public-smoke.cjs) funds a separate sender with $2.00, retries a $1.25 transfer with the same key, and requires the same payment ID, a settled status and balances of $0.75 and $1.25. It checks that administrative endpoints stay private before creating users. The [Chrome check](../tests/browser/hosted.cjs) verifies the guest flow at desktop and mobile widths and checks that a reload ends the session.

Both passed on the public domain with the gateway built from `cafb4e3` and supporting services from `99055af`. The checks are opt-in to avoid sending public traffic on each CI run.
