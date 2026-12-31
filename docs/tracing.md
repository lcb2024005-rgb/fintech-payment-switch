# Following a payment across services

Start the stack with the optional [Jaeger](https://www.jaegertracing.io/docs/) overlay.

```bash
docker compose -f docker-compose.yml -f compose.tracing.yml up -d --build
```

Send a simulated payment through [the local wallet](http://127.0.0.1:3000). Open [Jaeger](http://127.0.0.1:16686), select `gateway`, and search for `accept.payment`. The viewer binds to loopback. The collector receives OTLP/HTTP on port 4318 inside the Compose network. Its in-memory history disappears on restart.

| Span | Process | Work included |
| --- | --- | --- |
| `accept.payment` | Gateway | Idempotent transaction, reservation and fraud job |
| `dispatch.fraud_check` | Stream publisher | Pending-state check and Redis publication |
| `fraud.decide` | Python worker | Authoritative lookup, scoring, decision and stream acknowledgement |
| `dispatch.charge` | Provider worker | Charge attempt or retrieval and durable outcome |
| `dispatch.settlement` | Stream publisher | Settlement publication |
| `ledger.settle` | Ledger | Posting or recognition of an earlier posting |

Time between spans includes queuing and scheduling. A repeated delivery can create sibling spans. A blocked payment ends at the decision. A provider callback or later human review can resume work in a separate trace. Trace counts are unsuitable as an accounting ledger.

The gateway starts a trace inside each idempotent write. It ignores externally supplied tracing headers. Only W3C `traceparent` moves through outbox payloads and stream messages. The code does not attach credentials, account IDs, request bodies, amounts or provider errors to spans. Stream metadata cannot authorize a debit. Old rows without a parent start a separate trace. Batch export runs outside the payment transactions.

To use a private collector in Kubernetes, set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to its full traces URL ending in `/v1/traces` before rendering the workloads. All five workloads receive distinct service names. Omitting the variable disables export.

## Check the trace graph

In the [CI run for cafb4e3](https://github.com/lcb2024005-rgb/fintech-payment-switch/actions/runs/53087220005/job/164390442927), the receiver saw 160 traces. All 124 settled payments had the complete six-span chain. The denominator comes from the database. A declined or blocked payment can end earlier.

Install the [test dependencies](../README.md#testing), configure disposable `TEST_DATABASE_URL` and `TEST_REDIS_URL`, then run `python tests/integration/trace_pipeline.py`. The wrapper starts an ephemeral loopback receiver, runs the simulated multi-process pipeline and decodes Node OTLP JSON and Python OTLP protobuf. The test reads the root trace IDs for settled payments from PostgreSQL. Before stopping the workers it checks for each root's exact chain of parent span IDs, operations and service names. Missing or disconnected spans fail the test.
