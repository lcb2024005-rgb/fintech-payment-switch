# Fintech Payment Switch

A backend sandbox for exploring what happens when a payment request, fraud decision, provider callback or settlement message arrives more than once. The API accepts USD transfers between local wallets. You can run the entire flow offline or use Stripe in test mode. Live keys are rejected.

**Upgrading an existing database?** Read the [migration and incident notes](docs/payment-integrity.md#upgrading-an-existing-database) before you start any new services. Earlier versions could move balances before review and again at settlement.

## Follow a payment

```mermaid
flowchart LR
  A[Authenticated request] --> B[PostgreSQL reservation and outbox]
  B --> C[Redis fraud queue]
  C --> D[Python fraud worker]
  D -->|blocked| E[Release reservation]
  D -->|approved| F[Durable charge job]
  F --> G[Simulator or Stripe test]
  G -->|declined| E
  G -->|succeeded| H[Settlement outbox]
  H --> I[Redis settlement queue]
  I --> J[Ledger service]
  J --> K[One atomic debit and credit]
```

PostgreSQL holds the payment, decision, provider reference and settlement. Redis carries a payment ID. Consumers retrieve the amount and accounts from the database. The ledger service is the only code that posts a transfer between wallets. The transaction locks wallets in a consistent order and records one settlement per payment ID.

| API status | Meaning | Effect on funds |
| --- | --- | --- |
| `pending` | Waiting for fraud review | Reserved from available funds |
| `approved` | Waiting for provider submission or retry | Reserved |
| `processing` | Provider intent still open | Reserved |
| `settling` | Provider confirmed success | Reserved until posting |
| `settled` | Both wallets and the settlement record committed | Posted once |
| `blocked` or `failed` | Fraud rejection or confirmed provider failure | Reservation released |

The initial HTTP 201 response acknowledges acceptance. Poll the payment resource to see the outcome. Top-ups are separate simulated funding operations and use `completed`.

## Local demo

Use Docker Compose, Node.js 22 and a fresh local database. Commands below use PowerShell. Keep the sample credentials on your own machine. Copy the example only if you do not already have a local environment file.

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
docker compose up --build -d
docker compose ps
npm.cmd ci --prefix gateway
$env:DATABASE_URL = 'postgresql://gateway_user:gateway_secret_password@127.0.0.1:5432/payments_db'
npm.cmd --prefix gateway run seed
```

The example file explicitly sets `PAYMENT_PROVIDER=simulated`. Each seeded account receives one recorded $10,000 opening credit. The seed command skips existing users. If you changed the database credentials or port, adjust the host connection string. Keep the Compose database host set to `postgres` inside containers.

```powershell
$api = 'http://127.0.0.1:3000/api/v1'
function Get-DemoLogin([string]$name) {
  $body = @{email="$name@fintech.test"; password='password123'} | ConvertTo-Json
  Invoke-RestMethod "$api/auth/login" -Method Post -ContentType 'application/json' -Body $body
}
$alice = Get-DemoLogin 'alice'
$bob = Get-DemoLogin 'bob'
$headers = @{Authorization="Bearer $($alice.token)"; 'Idempotency-Key'=[guid]::NewGuid().ToString()}
$body = @{recipientId=$bob.user.id; amount='10.01'; currency='USD'} | ConvertTo-Json
$created = Invoke-RestMethod "$api/payments" -Method Post -Headers $headers -ContentType 'application/json' -Body $body
$created.payment
Invoke-RestMethod "$api/payments/$($created.payment.id)" -Headers $headers | Select-Object -ExpandProperty payment
Invoke-RestMethod "$api/wallets/$($alice.user.id)" -Headers $headers | Select-Object -ExpandProperty wallet
npm.cmd --prefix gateway run reconcile
```

Repeat the GET until the transfer settles. Alice should have $9,989.99. Retry the POST with the identical headers and body to see the same payment ID. Reusing the key for a different amount returns HTTP 409. A new transfer requires a new key. Remove the shell override with `Remove-Item Env:DATABASE_URL` before subsequent Compose commands so the containers continue using the database service name.

## API

All application routes begin with `/api/v1`. Pass the login token as a Bearer token. A payment accepts a recipient **user UUID**, an optional description and a USD amount from $0.50 through $999,999.99. Use decimal strings for exact cents. Keep each idempotency key to 1–255 printable non-space ASCII characters. The prefix `v2:` is reserved.

| Method and path | Purpose |
| --- | --- |
| POST `/auth/register`, `/auth/login` | Email and password authentication |
| POST `/auth/refresh` | Rotate a single-use refresh token |
| POST `/payments` | Create a reservation with an Idempotency-Key header |
| GET `/payments/:id`, `/payments?limit=20&offset=0` | View your payments and final status |
| GET `/wallets/:id` | View posted and available balances for your own user or wallet ID |
| POST `/wallets/:id/topup` | Simulate up to $100,000 of funding in development or test with an Idempotency-Key |
| POST `/webhooks/stripe` | Raw, signed Stripe test webhook |

The gateway listens on port 3000, the ledger service on 3001 and the fraud service on 8000. All three expose `/health`. Gateway and fraud metrics are available on `/metrics`, with Prometheus on port 9090. Compose publishes ports on loopback. The Nginx file is an optional example outside the default stack.

## Provider and scoring options

- For Stripe, set `PAYMENT_PROVIDER=stripe-test`, a private `sk_test_` key and the webhook signing secret in your untracked environment file. Configure test webhook forwarding to `/api/v1/webhooks/stripe`. This adapter uses Stripe's test card. Never use this project for live funds.
- For an offline demo, choose `simulated` in development or test. The API records the selected provider on each payment. A worker refuses to switch providers for outstanding work.
- The Python worker uses demo rules when trained artifacts are absent. A degraded health response reports this condition. `FALLBACK_THRESHOLD=0.55` and `FRAUD_THRESHOLD=0.85` are separate experiment settings. Neither value is calibrated against real customers. The public scoring preview is read-only. IP blocking defaults to off because many customers can share an address.
- To reproduce synthetic training, install the Python requirements below, then run `python -m src.model.train` inside the AI service directory and rebuild its image. Load only trusted joblib files. Model artifacts are excluded from Git. Synthetic test scores cannot establish real-world precision or recall.

## Verification

Run from the repository root with disposable PostgreSQL and Redis 7 instances. Integration tests use randomly named schemas and streams. The pipeline test launches a Python worker, the gateway HTTP app and the ledger consumer. The Stripe call is stubbed. Python needs to be available as `python` or via the `PYTHON` environment variable.

```powershell
npm.cmd ci --prefix gateway
npm.cmd ci --prefix ledger-service
python -m pip install -r ai-engine/requirements.txt pytest
npm.cmd --prefix gateway run lint
npm.cmd --prefix gateway test
python -m pytest ai-engine/tests -q
$env:TEST_DATABASE_URL = 'postgresql://gateway_user:gateway_secret_password@127.0.0.1:5432/payments_db'
$env:TEST_REDIS_URL = 'redis://127.0.0.1:6379'
npm.cmd --prefix gateway run test:integration
npm.cmd --prefix gateway run test:pipeline
```

The optional `k6 run tests/load/payment_stress_test.js` script uses real login responses on a local simulated stack. It measures acceptance. Check settlement lag and run reconciliation after the queue drains. See [the architecture review](docs/payment-integrity.md) for evidence, operating limits and the next tests to run.
