# Fintech Payment Switch · Windows verification report

19–20 December 2026 UTC · [Base revision 46257197](https://github.com/lcb2024005-rgb/fintech-payment-switch/tree/46257197c820fb1d767cc25dce529b835de582c3) · Local runs only

Across 13 qualifying k6 runs, **36,718 valid receipts matched 36,718 unique settlements**. The other 178 attempts returned no HTTP response or a server error during deliberate outages. None produced a payment row. No unexplained postings, wallet discrepancies or new dead letters were found in these runs.

The one-hour soak passed. **Security remains open.** The fraud image still has 51 high-severity package findings covering 15 advisory IDs. The scanner listed no fixed versions for these rows. **Update, 2026-12-29:** the image has since moved to a Wolfi base, and a Trivy 0.77.0 scan reported no findings. The rest of this report describes the earlier image.

## What was actually tested

- Windows PowerShell 7.7.0, Docker Desktop with a Linux x86-64 engine, Docker 29.5.3, Compose 5.1.4, 16 logical CPUs and 7.60 GiB visible to Docker. Node 22.24.0, Python 3.11.18, PostgreSQL 15.19, Redis 7.4.11 with AOF and k6 1.4.0. This was a shared laptop with other workloads, including an existing unrelated Docker project.
- The lab used separate volumes, a dedicated network and loopback ports. Each load created a fresh pair, funded one wallet with 5,000,000 cents and attempted USD 0.50 transfers using distinct scoped keys. The fraud engine used deterministic fallback rules. The gateway simulated the provider. No live Stripe payments or external Stripe test transactions were sent.
- The public checkout was copied into an isolated workspace. The user's existing checkout and staged changes were left intact. No push, pull request, public badge or GitHub Actions run was made.
- **Build boundary.** Runs 1–18 in the evidence used earlier builds. The qualifying ramp, steady, spike and seven failure tests used `environment/benchmark.patch`. The final `fintech-fixes.patch` adds the gateway header changes. The final gateway received both header tests, both passive scans, a Trivy rescan, an application regression run and the AC-powered hour-long test. Faults, shorter profiles and the 20-round race campaign were not repeated on that last header change. Totals combine these disclosed builds.
- The Linux AI build used local wheels matching the resolved Linux requirements. See `environment/python-linux.lock` and `environment/Dockerfile.offline`. The deliverable Dockerfile installs from the configured package index. Rebuilding later can change dependencies, base layers and scanner data.

## Money checks

The harness maintained receipts separately from the database. It matched the response ID and key to a settled ledger entry, the user/operation key, cached HTTP 201, parties, amount, currency, simulated provider reference, unique settlement, and one fraud-check, charge and settlement event per payment. It checked both account balances, total funding, replay conflicts, stream lag, pending deliveries and new dead letters. The read-only reconciler checked each wallet against its movements and verified settlement fields. A separate regression deliberately introduced offsetting errors and checked that reconciliation detected them.

A clean sample requires zero unfinished payments, no due outbox jobs, and zero pending or lagging entries for both consumer groups. The runner requires two such samples. Future five-minute rechecks can still exist. The delayed database audit is stronger.

**Final database snapshot.** After 356 seconds without a settlement, the lab held 59,736 payments, 59,736 settlements and 59,736 distinct posting IDs. This includes 59,735 k6 postings across all attempts, including excluded runs, plus one contract payment. The transferred sum was USD 29,868.00. Wallets held USD 1,000,002.00 against USD 1,000,002.00 in recorded synthetic top-ups. All 179,208 outbox entries were processed. There were 0 reconciliation anomalies, 0 negative wallets and 0 incomplete keys. Both application queues had zero pending entries, lag and dead letters. Deliberate dead letters went to isolated test streams.

## k6 load results

HTTP percentiles are measured on valid 201 responses in milliseconds. Settlement lag is in seconds, from PostgreSQL payment creation time to settlement timestamp. These timestamps approximate processing time and omit any delay before creation. Rates use scheduled duration. See `runs.csv` for measured wall duration, full error rates, sampling gaps and throughput including drain.

| Run | Attempts | Posted | Valid/s | HTTP p50 | p95 | p99 | Lag p50 | p95 | p99 | Errors | Drops |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Ramp | 3,479 | 3,479 | 12.885 | 9.30 | 16.80 | 24.50 | 0.820 | 1.307 | 1.460 | 0 | 0 |
| Steady 1 | 3,000 | 3,000 | 10.000 | 9.82 | 18.82 | 29.91 | 0.844 | 1.408 | 1.517 | 0 | 0 |
| Steady 2 | 2,999 | 2,999 | 9.997 | 9.96 | 19.23 | 26.19 | 0.827 | 1.378 | 1.464 | 0 | 0 |
| Spike | 2,224 | 2,224 | 17.108 | 8.42 | 31.50 | 93.87 | 0.729 | 1.037 | 1.263 | 0 | 0 |
| Steady 3 | 2,999 | 2,999 | 9.997 | 13.36 | 24.25 | 38.23 | 1.290 | 1.510 | 1.540 | 0 | 0 |
| Soak | 18,000 | 18,000 | 5.000 | 9.53 | 17.19 | 25.32 | 1.274 | 1.498 | 1.518 | 0 | 0 |

- **Ramp.** Four minutes rising from 1/s to 30/s and 30 seconds falling to zero. The busiest ten-second bin recorded 293 accepted transfers.
- **Steady.** Three uninterrupted 300-second runs at a target of 10/s. All 8,998 attempted requests were accepted and settled. A one-request difference at the window boundary is reported as measured. k6 reported no drops.
- **Spike.** The 130-second profile peaked at 50/s for 30 seconds. The receipt window from second 35 to 65 captured 1,500 successes, p95 32.50 ms and p99 96.84 ms. The largest sampled unfinished count in this window was 38. This establishes an observed operating point, not maximum sustainable capacity.
- **Frozen steady and soak gates.** At least 98% of target, HTTP and application error rates each below 1%, zero dropped iterations, valid HTTP p95 below 500 ms and p99 below 1,500 ms, settlement p95 below 5 s and p99 below 15 s. Outages and stress profiles were judged separately. After the host interruption, elapsed-time and issuance-gap checks were added and applied to the recorded data too.

### AC-powered soak on the final gateway

k6 measured 3,599.757 seconds with 18,000 requests, 18,000 accepted and 18,000 posted. The observed rate was 5.000/s. The largest gap between starts was 207 ms. HTTP p95 was 17.19 ms. Settlement p95 was 1.498 seconds.

Five-minute p95 moved from 16.64 to 15.20 ms (-8.6%). The 20% investigation trigger was not exceeded.

This last attempt ran on AC power with a temporary idle-sleep request. There were no overlapping QA scans, builds or other test suites during this hour. The application containers were recreated, the existing QA database and Redis data were retained, and the read-only reconciliation passed before starting.

| Container | Samples | First 5 min median MiB | Last 5 min median MiB | Peak MiB | Peak CPU % |
|---|---|---|---|---|---|
| gateway | 122 | 66.64 | 68.5 | 98.15 | 40.21 |
| ledger-service | 122 | 29.23 | 32.84 | 48.05 | 29.69 |
| ai-engine | 122 | 150.6 | 151.2 | 160.7 | 19.55 |
| postgres | 122 | 172.3 | 240.35 | 246.9 | 91.22 |
| redis | 122 | 6.53 | 6.88 | 9.457 | 6.72 |

The five measured containers retained their start times and restart counters, with no OOM flag at the end. There were 0 monitoring gaps, 0 negative balance samples and at most 8 unfinished transfers observed in the final run. These are periodic Docker samples. Memory can reflect a warming database cache. A single run cannot prove leak freedom.

## Failures injected during load

Each test targeted 5/s for 120 seconds and began its interruption after 100 receipts. All seven finished with clean reconciliation, no new application dead letters and zero generator drops. For the five kills, the script verified the target container had stopped before waiting 20 seconds. The graceful stop allowed 15 seconds to exit. Delay used Toxiproxy downstream latency of 250 ms with 25 ms jitter for 20 seconds.

| Scenario | Attempts | 201 | Posted | No reply | 5xx | Drops | HTTP p95 ms | Lag p99 s | First 201 s | Clean s |
|---|---|---|---|---|---|---|---|---|---|---|
| Gateway kill | 599 | 511 | 511 | 88 | 0 | 0 | 19.1 | 20.79 | 1.61 | 89.74 |
| Redis kill | 599 | 599 | 599 | 0 | 0 | 0 | 4009.0 | 22.71 | 1.49 | 90.25 |
| Postgres kill | 600 | 510 | 510 | 0 | 90 | 0 | 155.8 | 23.85 | 2.68 | 95.02 |
| Ledger stop | 599 | 599 | 599 | 0 | 0 | 0 | 15.5 | 22.30 | 0.05 | 94.80 |
| Redis delay | 600 | 600 | 600 | 0 | 0 | 0 | 277.6 | 1.66 | 0.17 | 106.55 |
| Ledger kill | 599 | 599 | 599 | 0 | 0 | 0 | 16.4 | 21.74 | 0.05 | 89.63 |
| Fraud kill | 599 | 599 | 599 | 0 | 0 | 0 | 17.8 | 22.40 | 0.06 | 89.98 |

First 201 measures from the restart or delay-removal request to completion of the first valid request started after that point. Clean time includes the remaining scheduled traffic and two final samples. It is an upper bound for this test and must not be called downtime. All were within the 600-second recovery budget.

- PostgreSQL logged crash recovery, redo completion and readiness. Redis reported loading AOF. Monitoring gaps during database or Redis unavailability are visible in the evidence. The checks cannot see transient states between samples.
- Redis interruption increased p95 acceptance time to 4.01 seconds. The IP-block middleware explicitly fails open when Redis fails, while authentication rate limiting returns 503 if its Redis operation fails. The request path remained available in this run with reduced IP protection.
- The delay test's receipt medians were 11.43 ms before, 263.48 ms during and 9.75 ms after injection. The first setup attempt failed before traffic because PowerShell identified as a browser. The [Toxiproxy middleware](https://github.com/Shopify/toxiproxy/blob/main/api.go) rejects browser user agents. The harness now identifies itself as a PowerShell client.
- The graceful ledger stop had a maximum observed lag of 61.42 seconds. Individual postings can wait substantially longer than p95 suggests.

## Excluded and failed attempts

1. The preliminary smoke posted 9/9. Early ledger and fraud kill tests each posted 599/599 on earlier builds. They are excluded from the rebuilt campaign.
2. The first gateway kill produced 590 attempts, 505 accepted and posted, 85 with no response and 9 dropped iterations. It failed the generator gate. Maximum settlement lag was 181.86 s, consistent with the three-minute outbox lease. Preallocated outage workers increased from 40 to 100 to cover five starts per second with ten-second timeouts. The zero-drop requirement was retained. The rerun passed. Its shorter tail does not eliminate the lease delay.
3. Windows standby stretched one scheduled 300-second run to 1,097.199 seconds. All 2,999 accepted payments settled, with a maximum lag of 802.97 seconds. The original runner used nominal duration and incorrectly passed it. The revised check rejects excessive elapsed time and a gap of five seconds or more between steady or soak starts. This run was replaced.
4. The first hour-long attempt suffered a long host suspension and resumed with an expired JWT. The generator was interrupted. A separate read-only audit matched all 6,237 successful receipts and found zero payments for 354 HTTP 401 responses. This is interruption evidence. No endurance result is attributed to it.
5. The next soak ran for 2,413.731 seconds before being stopped at 16% battery to preserve power for reconciliation. All 12,069 receipts posted once. HTTP p95 was 24.48 ms and settlement p95 was 1.50 s. The first and last complete five-minute HTTP p95 values were 21.82 and 33.70 ms, a 54.5% increase. The late window overlapped a gateway rebuild, passive scans and a regression rerun. The shortened test is excluded from the qualifying totals. No claim of a memory leak follows from that change.
6. At the first delayed snapshot the retained database contained 41,736 payments, 41,736 unique settlements and 125,208 processed events, with zero anomalies. After AC returned, the full-duration rerun used this data as its starting state. The additional contract fixture was counted only once.

## Concurrency, delivery and invariant checks

- **20 complete integration rounds.** 320/320 test-case executions, no skips, in 145.81 seconds on PostgreSQL 15 and Redis 7. The database deadlock count stayed 0 → 0 without an intervening database restart. These are repeated executions of 16 cases, not 320 independent test definitions.
- Each round included eight concurrent same-key payment requests, two competing reservations, duplicate top-ups, two dispatchers, ten competing settlement attempts, four refresh requests for one token, and 32 opposing transfers with 64 posting calls. Assertions covered a single effect per key, separate scopes, reservations, one refresh winner, correct debit and credit, and no overdraw. Counterparty and amount fields came from the database.
- **Live reclaim and poison.** Two temporary worker containers used isolated Redis streams. An abandoned pending delivery of an already-settled payment cleared after 62.642 seconds. The two wallet balances and single posting were unchanged. An invalid ID generated observed retry counts 1, 2 and 3, then one dead letter with the original ID and retry count 4 after 186.174 seconds. Both pending lists cleared. There were zero new ledger dead letters. An earlier readback attempt used an incomplete XRANGE command. The harness was corrected and the whole fixture rerun on fresh streams.
- The real consumer test and failure campaign demonstrate recovery in the observed schedules. No test forced a crash precisely between database COMMIT and XACK. The results support idempotent posting under duplicate delivery, without establishing exactly-once behavior for an external provider.
- **fast-check, seed 71203.** 1,000 money round trips plus 40 generated sequences of 2–10 operations. The model checked posted and available cents after each step, 2,000-cent conservation per pair, replay response equality, conflict handling, refused spends, duplicate deliveries and final reconciliation.
- **Hypothesis, seed 71203.** 300 bounded, repeatable scoring previews and 50 repeated-delivery cases passed. The preview tests assert that the scoring path does not invoke the IP-blocking client. The live Python fixture also ran eight competing database decisions and required exactly one successful transition.
- **Pipeline.** One end-to-end test in simulated mode and one with an offline Stripe adapter passed. Each exercised a real Python worker and an approved and a blocked payment. The Stripe callback tests used locally signed fixtures and checked missing or mismatched evidence, duplicate handling and provider ambiguity. Stripe's actual network, credentials, rate limits and settlement behavior were outside the run.

## Changes, regression evidence and coverage

| Finding | Change and check |
|---|---|
| Synthetic training inputs disagreed with inference | The original 10,000-row sample contained 9,840 sub-cent amounts and 146 inconsistent round-amount flags. The regression first failed. Training now rounds monetary inputs to cents, applies intentional rounding to the amount, and derives the flag and log features from that amount. Both counts are now zero. |
| Python test imports depended on the launch directory | Added a local pytest configuration. The training regression runs with the application suite. |
| Dependency alerts | Updated FastAPI from 0.115.6 to 0.168.3, Starlette from 0.41.3 to 1.11.2 and gateway semver from 7.8.5 to 7.8.6. Reran audits and HTTP schemas. The [semver advisory](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) gives the upstream context. |
| Unnecessary runtime packages | The Node images copy Node and production dependencies into Alpine and leave npm in the builder. The AI image removes setuptools after installing dependencies and checks package consistency. Linux uses [XGBoost CPU wheels](https://xgboost.readthedocs.io/en/stable/install.html) for the indicated architectures. Training, reload and inference passed on Windows and in the network-disabled x86-64 Linux container. No ARM build was tested. |
| Default wildcard CORS and cache policy | Eight of eight header assertions failed before the change. The final gateway disables cross-origin reads by default, supports one exact `CORS_ORIGIN`, and sends `Cache-Control: no-store`. Eight default and eight configured cases passed over two origins, with 200, 401 and 404 responses. A frontend on a separate origin must now be explicitly configured. See [Express CORS](https://expressjs.com/en/resources/middleware/cors.html) and the [OWASP REST checklist](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html). |
| Coverage missed three initial gates | Added real HTTP service lifecycle and access-control tests, worker lifecycle, concurrent decisions, invalid-model fallback and training/reload tests. Added expired HS256 and wrong-algorithm token tests. No coverage threshold was lowered. |

**Final source rerun.** Jest 37/37, c8-instrumented Node tests 37/37, pytest 30/30, plus the separate offline Stripe pipeline 1/1. ESLint on both Node services, Ruff and all five coverage gates exited zero. The integration cases above overlap with the suite. Do not add their counts to advertise a unique-test total.

| Scope | First lines / branches % | Final lines % | Final branches % | Goals % | Result |
|---|---|---|---|---|---|
| gateway | 79.52 / 66.53 | 91.46 | 76.35 | 80 / 70 | Pass |
| ledger | 68.02 / 79.63 | 90.10 | 77.03 | 75 / 70 | Pass |
| posting | 91.36 / 96.55 | 96.30 | 93.75 | 90 / 85 | Pass |
| idempotency | 92.19 / 85.00 | 92.19 | 85.71 | 90 / 80 | Pass |
| fraud | 49.89 / 36.11 | 93.49 | 77.78 | 70 / 65 | Pass |

The JavaScript figures are from c8 over both service source trees, including child processes. Standalone gateway Jest line coverage was 26.67% in the benchmark run. It is a different measurement and was not added to c8. The Python figures use coverage.py with branches enabled. The kit contains a GitHub Actions template and badge instructions. Badge publication awaits a real workflow run.

## API and security results

The gateway OpenAPI file is an authored QA contract. All 11 documented operations were exercised across 20 distinct operation/status combinations. Both the gateway contract and live FastAPI schema passed openapi-spec-validator. FastAPI health 200, scoring 200 and invalid amount 422 passed. These checks do not establish backward compatibility against an earlier independently published specification.

| Check | Actual outcome and remaining risk |
|---|---|
| npm audit | Production gateway 1 moderate → 0, ledger 0 → 0. With dev dependencies the final gateway has 22 moderate rows and the ledger has 5. These are dependency paths related to the [glob advisory](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g). The separate QA tooling had 4 moderate rows. No forced major-version changes were applied. |
| pip-audit | Original Windows requirements produced 14 Starlette advisory rows, 7 unique PYSEC IDs. The revised requirements and installed Windows environment each returned zero advisories. |
| Semgrep | 218 OWASP rules, 47 source files, zero findings and zero scanner errors on the selected source. The slow full-tree mount was replaced with a copied source set. File hashes were matched against the final tree. |
| Bandit | No high findings. Two medium B104 reports remain. One is a default host setting in config. The other is an IP input placeholder in the model. The containers listen internally and the QA host ports are on loopback. The medium-level scan remained nonzero. |
| Trivy | Earlier Node images each had 37 high and 1 critical package rows. Both rebuilt images had 0 high or critical rows, as did the later gateway after the header changes. AI moved from 53 high rows to 51 high rows, zero critical. Two fixable vendored package findings were removed. The remaining 51 rows cover 15 Debian vulnerability IDs with no fix listed by that scan. The AI image gate failed. |
| Gitleaks | Full available Git history produced 3 flags in commit `96bd76d`. Two match test placeholders, one a test idempotency value. These were reviewed as fixtures. The scanner remains nonzero. This is not an assertion that the full repository or local environment contains no secrets. No values are published. |
| ZAP baseline | Before 66 pass, 2 warnings. After 67 pass, 1 warning for non-storable content. Both had zero configured FAIL alerts and exit 2. The spider reported a 404 at the API root. Discovery was limited. |
| ZAP API | [Passive safe mode](https://www.zaproxy.org/docs/docker/api-scan/) against five GET routes. Before 118 pass, 2 warnings. After 119 pass, 1 warning about a Unix timestamp in Prometheus metrics. Both had zero configured FAIL alerts and exit 2. These are rule counts. Protected endpoints returned 401 to the unauthenticated scanner. There was no active exploit phase or authenticated penetration test. |

### Manual review against the [OWASP API Top 10](https://owasp.org/API-Security/editions/2023/en/0x11-t10/)

| Area | Observed controls and scope limits |
|---|---|
| API1 · Object authorization | Both wallet aliases denied foreign reads and top-ups with 404. A third account could not read the payment or see it in history. Both participants could view it. |
| API2 · Authentication | Missing, expired, incorrect-algorithm and disabled-account cases were rejected. Refresh rotation and reuse races passed. Verify issuer, audience, mandatory expiry and revocation semantics independently before stronger claims. |
| API3 · Property authorization | Submitted sender, status and fraud-score fields did not replace authenticated ownership or the pending decision. Invalid money precision was rejected. Read-only preview had no blocking side effect. |
| API4 · Resource consumption | Five empty login forms gave 400, the sixth 429 with Retry-After 60. Another request after 65 seconds gave 400 with four slots remaining. The concurrent limiter test also passed. Size guard 413 and invalid pagination 400 passed. Trusted proxy configuration was reviewed. Multi-proxy rate-limit bypass resistance and a general payment throttle were not established. |
| API5 · Function authorization | Wallet and payment routes use authenticated identity. A missing-signature webhook failed. Simulated top-ups remain demo functionality. No production admin or merchant permission model was certified. |
| API6 · Business flows | Duplicate keys, overspending, replay conflicts and duplicate postings tested. Synthetic funding and automation abuse controls remain demo limitations. |
| API7 · SSRF | Reviewed the fixed service and provider destinations in the tested flows. No live outbound probing or comprehensive egress assessment. |
| API8 · Misconfiguration | Header reruns described above. Application containers ran as non-root. Reviewed loopback publications, public health, metrics and documentation. Restrict operational endpoints before network exposure. |
| API9 · Inventory | The gateway contract, FastAPI schemas and local Compose services were checked. No deployed or historical endpoint discovery was performed. |
| API10 · Unsafe upstream consumption | Tested provider errors, signed callback matching, stale ambiguous charges, duplicate deliveries and canonical database values. Checked parameterized SQL paths and an apostrophe-containing description round trip. No blanket injection-resistance claim. |

## Synthetic model evaluation

Fixed seed 42. An 80/20 stratified split of 10,000 synthetic examples gave 2,000 held-out rows and 60 positive labels. Retraining and two-file reload passed. Sixteen sampled inference feature vectors and scores matched the evaluation calculations within the harness tolerance.

| Classifier | Threshold | TP | FP | TN | FN | Precision | Recall |
|---|---:|---:|---:|---:|---:|---:|---:|
| Hybrid | 0.85 | 57 | 0 | 1,940 | 3 | 100% | 95% |
| XGBoost only | 0.50 | 60 | 1 | 1,939 | 0 | 98.36% | 100% |

Hybrid average precision and ROC AUC were both 1.0 on this split. Synthetic label-conditioned amounts, timing and IP ranges make the problem unusually separable. Three positives were still missed at the selected threshold. These numbers cannot estimate real fraud accuracy, false-positive cost or robustness to distribution change.

## Reproduction and publication

The kit includes the complete patch, scripts and `REPRODUCE.md`. Run it on a fresh checkout at the base revision. The separate evidence archive contains `runs.csv`, per-attempt timings without user identifiers, reconciler exits, coverage, security summaries, version information, checkpoints, checksums and both patch revisions. The HTML dashboard is offline and uses the same recorded results.

For a stronger follow-up, repeat the profiles on a dedicated host and recheck the latest base-image fixes, rerun the actual workflow on GitHub and test provider behavior against authorized Stripe test infrastructure. No production reliability, financial compliance, fraud detection guarantee or security certification follows from this campaign.
