<div align="center">

# 🔐 AI-Powered Fintech Payment Gateway

**A distributed, high-concurrency payment processing system with real-time AI fraud detection**

[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Python](https://img.shields.io/badge/Python-3.11+-3776AB?style=flat-square&logo=python&logoColor=white)](https://python.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15+-4169E1?style=flat-square&logo=postgresql&logoColor=white)](https://postgresql.org/)
[![Redis](https://img.shields.io/badge/Redis-7+-DC382D?style=flat-square&logo=redis&logoColor=white)](https://redis.io/)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?style=flat-square&logo=docker&logoColor=white)](https://docker.com/)
[![License](https://img.shields.io/badge/License-MIT-green?style=flat-square)](LICENSE)

</div>

---

## Overview

A production-grade payment gateway that processes financial transactions synchronously through an ACID-compliant PostgreSQL ledger while offloading real-time fraud detection to an asynchronous Python ML microservice. Designed for horizontal scalability, zero data inconsistency, and autonomous threat mitigation.

---

## Architecture

```mermaid
graph TB
    Client["🌐 Client Applications"] --> LB["⚖️ L7 Load Balancer<br/>Nginx / HAProxy"]
    
    LB --> GW1["🟢 Node.js Gateway #1"]
    LB --> GW2["🟢 Node.js Gateway #2"]
    LB --> GWN["🟢 Node.js Gateway #N"]
    
    GW1 & GW2 & GWN --> Redis[("🔴 Redis<br/>Rate Limits · Sessions<br/>Dist Locks · Idempotency")]
    GW1 & GW2 & GWN --> PG[("🐘 PostgreSQL<br/>Wallets · Ledger<br/>ACID Transactions")]
    GW1 & GW2 & GWN --> Stripe["💳 Stripe API"]
    GW1 & GW2 & GWN --> MQ["📨 Message Broker<br/>RabbitMQ / Redis Streams"]
    
    MQ --> AI["🤖 Python AI Engine<br/>FastAPI + XGBoost"]
    AI --> Redis
    
    Prometheus["📊 Prometheus"] --> Grafana["📈 Grafana Dashboards"]
    GW1 & GW2 & GWN & AI --> Prometheus

    style Client fill:#1a1a2e,stroke:#e94560,color:#eee
    style LB fill:#16213e,stroke:#0f3460,color:#eee
    style GW1 fill:#0f3460,stroke:#533483,color:#eee
    style GW2 fill:#0f3460,stroke:#533483,color:#eee
    style GWN fill:#0f3460,stroke:#533483,color:#eee
    style Redis fill:#4a0000,stroke:#dc382d,color:#eee
    style PG fill:#1a1a4e,stroke:#4169e1,color:#eee
    style Stripe fill:#2d1a4e,stroke:#635bff,color:#eee
    style MQ fill:#1a3a2e,stroke:#00b894,color:#eee
    style AI fill:#2d1a1a,stroke:#e17055,color:#eee
    style Prometheus fill:#1a2a1a,stroke:#e6522c,color:#eee
    style Grafana fill:#1a2a2a,stroke:#f9a825,color:#eee
```

---

## Features

### 💰 Payment Processing
- **Atomic SQL Transactions** — All balance mutations wrapped in `BEGIN/COMMIT/ROLLBACK` with row-level locking (`SELECT ... FOR UPDATE`)
- **Idempotent API** — Redis-backed idempotency keys prevent duplicate charges from retries or double-clicks
- **Stripe Integration** — Simulated charge processing with cryptographic webhook signature validation (HMAC)

### 🤖 AI Fraud Detection
- **Async Risk Scoring** — Transaction metadata (velocity, amount, geo, IP) forwarded via message broker to the Python AI engine without blocking the payment response
- **ML Classification** — XGBoost / Isolation Forest model scores anomaly probability in real time
- **Auto-Block** — High-risk verdicts write blocking rules directly to Redis; the gateway drops subsequent requests from flagged IPs instantly

### 🛡️ Security & Hardening
- **Sliding-Window Rate Limiting** — Redis-backed, per-IP and per-user request throttling
- **SQL Injection Protection** — Middleware sanitizes payloads before they reach the database layer
- **Payload Size Enforcement** — Rejects abnormally large JSON bodies at the gateway
- **JWT Authentication** — Stateless, token-based auth with configurable expiry and refresh

### ⚡ Performance & Scalability
- **L7 Load Balancing** — Nginx/HAProxy with least-connections algorithm across N Node.js instances
- **Connection Pooling** — Managed database connection pools prevent resource exhaustion under load
- **Distributed Locking** — Redis-backed locks prevent race conditions during concurrent balance operations
- **Horizontal Pod Autoscaling** — Kubernetes HPA scales Node.js and AI pods based on CPU utilization

---

## Tech Stack

| Layer | Technology |
|---|---|
| API Gateway | Node.js 18+ · Express |
| AI Engine | Python 3.11+ · FastAPI · scikit-learn · XGBoost |
| Database | PostgreSQL 15+ |
| Cache / State | Redis 7+ |
| Message Broker | RabbitMQ / Redis Streams |
| Payments | Stripe API |
| Load Balancer | Nginx / HAProxy |
| Containers | Docker · Docker Compose |
| Orchestration | Kubernetes (EKS / GKE) |
| CI/CD | GitHub Actions |
| Monitoring | Prometheus · Grafana |

---

## Prerequisites

- [Node.js](https://nodejs.org/) >= 18.x
- [Python](https://python.org/) >= 3.11
- [Docker](https://docker.com/) & Docker Compose
- [PostgreSQL](https://postgresql.org/) >= 15 (or use Docker)
- [Redis](https://redis.io/) >= 7 (or use Docker)
- A [Stripe](https://stripe.com/) test-mode API key

---

## Quick Start

### 1. Clone the repository

```bash
git clone https://github.com/your-org/apiGateways.git
cd apiGateways
```

### 2. Configure environment variables

```bash
cp .env.example .env
# Edit .env with your configuration (see Environment Variables below)
```

### 3. Launch with Docker Compose

```bash
docker-compose up --build
```

This starts **all services** — the Node.js API gateway, Python AI engine, PostgreSQL, Redis, and the message broker.

### 4. Seed test data

```bash
docker-compose exec api node scripts/seed.js
```

### 5. Verify

```bash
curl http://localhost:3000/health
# → { "status": "ok", "services": { "postgres": "connected", "redis": "connected", "ai_engine": "healthy" } }
```

---

## API Endpoints

### Authentication

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/v1/auth/register` | Register a new user |
| `POST` | `/api/v1/auth/login` | Authenticate and receive JWT |
| `POST` | `/api/v1/auth/refresh` | Refresh an expired token |

### Wallets

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/v1/wallets/:id` | Get wallet balance |
| `POST` | `/api/v1/wallets/:id/topup` | Add funds to wallet |

### Payments

| Method | Endpoint | Description | Headers |
|---|---|---|---|
| `POST` | `/api/v1/payments` | Initiate a payment | `Idempotency-Key: <uuid>` |
| `GET` | `/api/v1/payments/:id` | Get payment status | — |
| `GET` | `/api/v1/payments` | List payment history | — |

### Webhooks

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/v1/webhooks/stripe` | Stripe webhook receiver (signature-validated) |

### System

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/health` | Service health check |
| `GET` | `/metrics` | Prometheus metrics endpoint |

---

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `NODE_ENV` | Runtime environment | `development` |
| `PORT` | API gateway port | `3000` |
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://user:pass@localhost:5432/payments` |
| `REDIS_URL` | Redis connection string | `redis://localhost:6379` |
| `JWT_SECRET` | Secret key for JWT signing | — |
| `JWT_EXPIRY` | Token expiration duration | `15m` |
| `STRIPE_SECRET_KEY` | Stripe API secret key (test mode) | — |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret | — |
| `AI_ENGINE_URL` | Python AI service URL | `http://ai-engine:8000` |
| `BROKER_URL` | RabbitMQ / Redis Streams URL | `amqp://localhost:5672` |
| `RATE_LIMIT_WINDOW_MS` | Rate limit window (ms) | `60000` |
| `RATE_LIMIT_MAX_REQUESTS` | Max requests per window | `100` |
| `LOG_LEVEL` | Logging verbosity | `info` |

---

## Project Structure

```
apiGateways/
├── docker-compose.yml          # Full-stack local environment
├── .env.example                # Environment variable template
├── .github/
│   └── workflows/
│       └── ci.yml              # CI/CD pipeline
│
├── gateway/                    # Node.js API Gateway
│   ├── Dockerfile
│   ├── package.json
│   ├── src/
│   │   ├── app.js              # Express application setup
│   │   ├── server.js           # Server entry point
│   │   ├── config/             # Configuration management
│   │   ├── middleware/         # Auth, rate-limit, validation, security
│   │   ├── routes/             # API route definitions
│   │   ├── controllers/       # Request handlers
│   │   ├── services/          # Business logic (payments, wallets)
│   │   ├── models/            # Database models & queries
│   │   ├── utils/             # Helpers (logger, idempotency, locks)
│   │   └── workers/           # Message broker consumers
│   └── tests/
│       ├── unit/
│       └── integration/
│
├── ai-engine/                  # Python AI Microservice
│   ├── Dockerfile
│   ├── requirements.txt
│   ├── src/
│   │   ├── main.py             # FastAPI application
│   │   ├── model/              # ML model loading & inference
│   │   ├── schemas/            # Pydantic request/response models
│   │   ├── services/           # Fraud scoring logic
│   │   ├── config.py           # Service configuration
│   │   └── worker.py           # Message broker consumer
│   ├── models/                 # Serialized ML model files
│   └── tests/
│
├── infra/                      # Infrastructure & deployment
│   ├── nginx/
│   │   └── nginx.conf          # Load balancer configuration
│   ├── k8s/                    # Kubernetes manifests
│   │   ├── gateway-deployment.yaml
│   │   ├── ai-engine-deployment.yaml
│   │   ├── hpa.yaml
│   │   └── services.yaml
│   └── monitoring/
│       ├── prometheus.yml      # Prometheus scrape config
│       └── grafana/            # Dashboard JSON definitions
│
├── scripts/                    # Utility scripts
│   ├── seed.js                 # Database seeder
│   └── migrate.js              # Schema migrations
│
└── docs/                       # Additional documentation
```

---

## Docker Compose Services

| Service | Port | Description |
|---|---|---|
| `gateway` | `3000` | Node.js API Gateway |
| `ai-engine` | `8000` | Python FastAPI AI Engine |
| `postgres` | `5432` | PostgreSQL Database |
| `redis` | `6379` | Redis Cache & State |
| `rabbitmq` | `5672` / `15672` | Message Broker / Management UI |
| `prometheus` | `9090` | Metrics Collection |
| `grafana` | `3001` | Monitoring Dashboards |

---

## Testing

```bash
# Run Node.js unit tests
cd gateway && npm test

# Run Node.js integration tests
cd gateway && npm run test:integration

# Run Python AI engine tests
cd ai-engine && pytest

# Run all tests via Docker
docker-compose run --rm gateway npm test
docker-compose run --rm ai-engine pytest
```

---

## Monitoring

Once running, access the observability stack:

- **Grafana Dashboards** → `http://localhost:3001` (default: admin/admin)
- **Prometheus** → `http://localhost:9090`
- **RabbitMQ Management** → `http://localhost:15672` (default: guest/guest)

### Key Metrics Tracked

| Metric | Description |
|---|---|
| `api_request_duration_p99` | API response latency (99th percentile) |
| `db_pool_active_connections` | Active PostgreSQL connection pool count |
| `db_pool_waiting_requests` | Queued requests waiting for a DB connection |
| `redis_memory_used_bytes` | Redis memory consumption |
| `ai_inference_duration_ms` | ML model inference time |
| `fraud_detections_total` | Total transactions flagged as fraudulent |
| `blocked_ips_total` | IPs auto-blocked by the AI engine |
| `payments_processed_total` | Total successful payment transactions |

---

## CI/CD Pipeline

The GitHub Actions workflow (`.github/workflows/ci.yml`) runs on every push:

1. **Lint** — ESLint (Node.js) + Bandit (Python) security scanning
2. **Test** — Unit and integration test suites
3. **Build** — Multi-stage Docker image builds
4. **Push** — Images pushed to container registry
5. **Deploy** — Rolling update to Kubernetes cluster

---

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'feat: add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

Please ensure all tests pass and linting is clean before submitting.

---

## License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.

---

<div align="center">

**Built with ❤️ for financial-grade reliability**

</div>
