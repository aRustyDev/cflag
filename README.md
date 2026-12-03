# cflag

The local proof of concept uses Node.js 24.22 or later on the Node 24 line, or Node.js 26.12 or later. From a fresh checkout run:

```sh
npm ci
npm run dev
```

The command seeds the local Flagship app (use `FLAGSHIP_APP_ID` to override the synthetic default) and starts the fixture, API, and private report Worker on `http://127.0.0.1:5173`. The fixture exposes `/__poc/smoke` for local topology checks. SQLite and Flagship state reside in `.cloudflare/state`, or in the directory specified by `CFLAG_STATE_DIR`. No Cloudflare account or credentials are required.

Run the acceptance checks with `npm run typecheck` and `npm run smoke:topology`. The smoke test uses temporary state directories and port 18787. It restarts the Workers to verify SQLite persistence and checks a second state directory for isolation.

The [implementation specification](docs/implementation-spec.md) describes the planned experiment and reporting behavior.

Run `npm run smoke:assignment` to verify local Flagship assignment, rollout coverage, and restart stability. The fixture uses synthetic identities and an HMAC key intended for local testing.

Run `npm run smoke:capture` to verify acknowledged fact writes, retry behavior, restart persistence, and isolation.

Run `npm run smoke:aggregate` to verify fixed-cutoff report aggregation and watermarks.

Run `npm run smoke:e2e` to verify Flagship assignment, acknowledged capture, conversion, retry, and reporting together.

Local topology verification uses Node 24.22.0, npm 11.19.1, cf 1.0.0-rc.7, Cloudflare Vite plugin 2.0.0-rc.7, Miniflare 5.20261127.1-beta, TypeScript 5.9.3, and compatibility date 2026-11-30. The fixture binds local `FLAGS` and the named `Capture` service. The API owns separate SQLite `ExperimentCatalog` and `ExperimentFacts` namespaces and binds the named private `ReportRunner`, which also binds both namespaces. All workers use isolated local state with remote bindings disabled. The topology smoke test invokes the report scheduled handler through Local Explorer with a fixed timestamp and checks an unseeded Flagship store.

Run `npm run smoke:catalog` to verify authenticated draft creation, idempotency, persistence and scope isolation using synthetic signed Access tokens. The local admin API is available under `/v1/` on the development port. Requests require a signed Access assertion for the configured `ACCESS_ISSUER`, `ACCESS_AUDIENCE`, `CFLAG_PROJECT` and `CFLAG_ENVIRONMENT`. Set `CFLAG_ADMIN_ACTORS` to a JSON array of Access subject IDs and authorized service actors for the configured project and environment. Service actors use the `service:` prefix followed by their Access client ID. Scope components must be nonempty and cannot contain a slash. The remote signing-key path is exercised with a synthetic issuer and fault injection off. Synthetic signing-key overrides and raw fixture capture are available in tests with `CFLAG_TEST_FAULTS=1`.

Run `npm run smoke:ledger` to check scoped capture, producer receipts, batch limits, atomic failures, and event and receipt windows. This test uses a test-gated confirmation fixture pending the publication implementation. Configure producer IDs through `CFLAG_PRODUCERS` and service binding properties.

Run `npm run smoke:publication` to test Flagship publication against the local flag store, including lost replies, conflicts, fencing and launch warnings. Hosted publication requires `FLAGSHIP_ACCOUNT_ID`, `FLAGSHIP_APP_ID` and the `FLAGSHIP_API_TOKEN` Worker secret.

Run `npm run smoke:managed-aggregate` to verify fixed-cutoff aggregation against a scoped run and its configured conversion metric.

Run `npm run smoke:managed-sdk` to verify managed Flagship evaluation and acknowledged capture through the application fixture. The fixture receives its expected run through `CFLAG_MANAGED_RUN` and uses the `CFLAG_SUBJECT_SECRET` Worker secret for scoped HMAC identifiers. The smoke test supplies a synthetic key and enables fault injection locally. It also compares manual and Cron snapshots from matching inputs and verifies retries, lineage, out-of-order delivery, and crossover detection.

Run `npm run smoke:report-jobs` to verify durable manual and scheduled report submissions, pinned inputs, receipt gates, lease fencing, and retry recovery in the local runtime. Completed jobs persist immutable descriptive snapshots. Authenticated clients can read status and the latest report. During a historical snapshot migration, the latest report endpoint returns a retryable 503 until the catalog has scanned its history. Final snapshots include binary inference and quality checks. Run `npm run smoke:inference` to compare SRM and confidence intervals against independent reference vectors.

Hosted staging uses `CFLAG_ENVIRONMENT=staging` and a distinct hosted `FLAGSHIP_APP_ID`. This selects separate `cflag-staging-api`, `cflag-staging-report`, and `cflag-staging-fixture` Workers and their Durable Object namespaces. Staging rejects the synthetic local Flagship app and local fault-injection settings. Hosted routes, Access policies, operator identities, and credentials must be configured for the selected staging account before qualification.

The parameterized production profile requires explicit isolated Worker names, hostnames, Flagship and Access inputs (including distinct app and API audiences), a human bootstrap subject, and producer IDs. Its default build declares no public domains or scheduled report trigger. `npm run smoke:production-profile` validates synthetic configuration; `npm run smoke:app-access` and `npm run smoke:app-access-production` exercise app assertion validation locally. The optional `smoke:app-access-live-keys` requires `CFLAG_ACCESS_ISSUER` and fetches public Access keys. These checks do not establish hosted Access policy enforcement or authorize deployment; follow the holds in [the release gate](docs/production-release-gate.md).

### Scoped operator authority

Hosted environments enable catalog-backed authority. Before the first request, set `CFLAG_AUTHORITY_BOOTSTRAP` to an Access user subject ID. The first catalog initialization grants that human administrator authority and records the bootstrap. Existing catalog data remains in place. Resolve any in-flight legacy publication before switching the hosted configuration.

An administrator sends `PUT /v1/authority/grants` with an `Idempotency-Key` and `{"actor":"<Access subject>","roles":["operator"]}`. Roles are `admin`, `operator`, and `approver`. Service actors use `service:<Access client ID>` and may not receive the approver role. An empty role list revokes a grant. Every successful grant change increments its version, invalidating prior approvals. The last administrator cannot be removed.

An operator creates a draft. A separate human approver sends `POST /v1/runs/<runId>/approvals` with an `Idempotency-Key` and `{"expectedRevision":1}`. The operator submits `POST /v1/runs/<runId>/publish` with the returned `approvalId`, the expected revision, and a stable idempotency key. The approval is bound to the run revision and Flagship policy digest. Grant, approval, and execution records are retained in catalog SQLite. An administrator can read publication evidence at `GET /v1/runs/<runId>/publication-audit`. An admitted publish finishes under its publication lease even if authority changes during the external Flagship request.

For a confirmed run whose enrollment window has ended, a human approver can send `POST /v1/runs/<runId>/close-approvals` with an `Idempotency-Key` and `{"expectedLifecycleRevision":1}`. A different operator then sends `POST /v1/runs/<runId>/close-enrollment` with its own idempotency key and `{"expectedLifecycleRevision":1,"approvalId":"<approval ID>"}`. The first successful request records terminal `lifecycle.state` as `closed` with lifecycle revision 2. Existing runs without a `lifecycle` field have lifecycle revision 1. The original policy revision, fact windows, receipt deduplication, and reports retain their existing meaning. The administrator audit includes closure approvals and the accepted execution.

Run `npm run smoke:authority` to exercise scoped grants, revocation, approval and publication retries with synthetic Access assertions. The legacy local workflow remains available unless `CFLAG_AUTHORITY_ENABLED=1` is set.
