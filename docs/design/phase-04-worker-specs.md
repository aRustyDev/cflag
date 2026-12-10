# Fulcrum Worker and component specifications

Status: phase-four draft, independent review pending. Source and accepted phase-three candidate: `70e280d607fd43806354e6ef0033a5791d1f60d5bbacadc0ace2971072485355`; current source is the implementation at that revision, and proposed production interfaces are identified below. [Seams](initial-seams.md), [decomposition](phase-03-decomposition.md), [implementation contract](../implementation-spec.md), and [configuration](../../cloudflare.config.ts) govern this design. Historical [hosted evidence](../staging-evidence.md) covers synthetic staging candidate `7bb39af` and its stated workload and configuration only. It is not qualification for this revision, production, a split Publisher, or Deja. F-001–F-008 and C-001–C-010 refer to the preserved uncommitted phase-one draft inventory, not a new acceptance claim.

## Topology and capability map

```mermaid
flowchart LR
  Operator -->|Access JWT| API[API Worker]
  subgraph APIHOST[API Worker current exports]
    Capture[Capture private entrypoint]
    Catalog[Catalog DO per project/environment]
    Facts[Facts DO per run]
  end
  App[Application Worker and SDK] -->|Flagship binding| Flag[Native Flagship]
  App -->|producer binding| Capture
  API --> Catalog
  API --> Facts
  Capture -->|managed run lookup| Catalog
  Capture --> Facts
  API -->|private run job| Runner[ReportRunner Worker]
  Cron --> Runner
  Runner --> Catalog
  Runner --> Facts
  API -->|current management call| Management[Flagship management API]
  API -.->|conditional claimed intent| Publisher[Private Publisher proposed]
  Publisher -.-> Management
```

[API](#api-worker) hosts [Capture](#capture-component), [Catalog](#catalog-component) and [Facts](#facts-component); [ReportRunner](#report-runner-worker) is separate. [Application/SDK](#application-and-sdk) is an integration role and fixture, not a general assignment service. [Publisher](#conditional-private-publisher) is a proposed conditional Worker, not an implemented entrypoint. Query, DQC and Bandit roles and Queue, Workflow, K2 and Basin components are deferred alternatives, not current Workers. C-001 describes isolated local and hosted topology; F-006/F-007 and C-008/C-009 cover operation and recovery. Existing `docs/src/workers` names describe broader design concepts, not proof that those Workers are deployed.

Bindings grant access to exported methods; the least-privilege capabilities below are desired restrictions, not claims that current DO namespace bindings enforce method-level authorization. Exact provider permissions, account boundaries, credential issuance and binding isolation require qualification. Do not assume cross-account binding.

| Principal | Current access and intended operation | Required restriction or gap |
|---|---|---|
| Operator | Access-verified API HTTP calls | Configured actor and project/environment scope; control-plane provisioner separate from runtime actor. |
| API | Catalog and Facts DO namespaces, ReportRunner service, Flagship management secret | Operate drafts, claims and initialization; only one publisher writes run flags. Proposed Publisher extraction moves management credential only after its scope is proven. |
| Application | Native Flagship and producer-configured private Capture binding | Trusted producer identity comes from binding props; current allowlist alone does not enforce general per-producer run/tenant scope. Qualify explicit authorization before Deja. |
| Runner | Catalog and Facts namespace bindings | Claim jobs, pin watermark, request aggregate and fenced completion/failure. Namespace binding itself may expose more methods; enforce narrower capabilities before treating it as isolated privilege. |
| Conditional Publisher | Proposed private API caller only; scoped Flagship management credential | Execute fixed claimed app/definition, return observation to API; no independent Catalog settlement. Scope, revocation and service authentication remain open. |

## API Worker

**Scope:** F-002, F-004–F-006; C-002, C-003, C-005, C-007. [HTTP implementation](../../workers/api/admin.ts), [publication](../../workers/api/publish.ts). Public `fetch` verifies Access JWT issuer, audience, signature, expiry and configured actor; mutating requests apply origin/cookie checks. Runtime configuration fixes project and environment. Access keys unavailable yields 503; invalid or forbidden identities yield 401/403. Do not place credentials, subject identifiers or payloads in shared logs.

| Current HTTP entrypoint | Effect |
|---|---|
| `POST /v1/runs` | Validate configuration and `Idempotency-Key`, create scoped draft through Catalog. |
| `GET /v1/runs/{runId}` | Read scoped draft. |
| `POST /v1/runs/{runId}/publish` | Require key and `expectedRevision`; orchestrate claim, Facts initialization, marker, provider read/create/readback and fenced settlement. |
| `POST /v1/runs/{runId}/report-jobs` | Require key and empty body; submit durable job and asynchronously kick Runner; return job status URL. Cron can recover a lost kick. |
| `GET /v1/report-jobs/{jobId}` | Return job state and completed snapshot ID. |
| `GET /v1/runs/{runId}/reports/latest` | Return latest completed snapshot; not-ready 404 or migration 503. |

Changed same-key inputs conflict; a timeout does not prove a failed provider or durable operation. Retain request key, consult Catalog and reconcile. Catalog owns all audit, state and settlement; API orchestrates but does not substitute a cross-DO transaction. API health requires serving validated requests; readiness requires scoped dependencies and credentials sufficient for the enabled operation. Logs identify errors and job/operation state without event bodies. Recovery and bootstrap apply the [common operating procedure](#deployment-recovery-and-cleanup).

## Capture component

**Current host:** API Worker private `Capture` entrypoint; F-003, C-004/C-007. [Source](../../workers/api/index.ts) exports `append(runId,input,...)` and `conversionMetric(runId)`; props supply producer identity. Its fixture, benchmark, smoke and fault RPCs are explicitly gated by their corresponding configuration and are not general production contracts. `append` checks producer allowlist, and benchmark has an additional configured single-run restriction. For managed runs it synchronously reads Catalog and requires confirmed publication and ledger initialization, then normalizes and hashes facts and calls Facts. Explicitly enabled matching PoC fixture runs resolve locally instead of that Catalog lookup. A Catalog outage can therefore block managed capture even if Facts is healthy.

The producer sends stable event IDs, identity-derived subject key, run/revision, event type, occurrence time and applicable metric; Facts returns durable `(producerId,eventId,sequence)` receipts or invalid, unknown-run or conflict. A lost reply is ambiguous: replay the identical event, decision and time, never repeat the business effect merely to retry delivery. Current general allowlisting is not sufficient producer/run/tenant authorization. Proposed admission must bind producer to authorized project, environment and run, with revocation and cross-run-denial tests. No cross-service signed envelope is currently provided by subject HMAC.

## Catalog component

**Current host:** API-owned `ExperimentCatalog` DO per project/environment; F-002, F-004/F-005, C-003/C-005/C-006. [Source](../../workers/api/index.ts) and [job state](../../workers/api/jobs.ts). SQLite state is authoritative for drafts, actor/action/key idempotency, publication intent and audit, ledger-initialized marker, job claims and immutable snapshots/latest. API uses `createDraft`, `getDraft`, `claimPublish`, `markLedgerInitialized`, `finishPublish`, `submitReport`, `reportJob`, and `latestReport`; Runner uses `enqueueReports`, `eligibleReports`, `claimReport` and `updateReport`. These are current internal RPC methods, not externally exposed public APIs or proof of method-level privilege enforcement.

Publication claim pins desired definition/digest, app, revision and lease token. Marker and outcome use that token; stale settlement cannot confirm. Report claim pins phase/cutoff and persists watermark once obtained; `updateReport` accepts watermark, complete aggregate or failure under the active token. Catalog computes the snapshot from the aggregate and atomically settles job, immutable snapshot and latest pointer. A failed or stale refresh leaves the last completed snapshot readable. Inference quality gates and version lineage are defined by [results](../../workers/report/results.ts) and [implementation contract](../implementation-spec.md). Ready means its scoped storage and required schema are available; monitor claim failures, stuck leases and snapshot migration. Recovery must reconcile intent, leases and latest pointers with Facts and provider state.

## Facts component

**Current host:** API-owned `ExperimentFacts` DO per scoped run; F-003–F-005, C-004/C-006. [Source](../../workers/api/facts.ts). API publisher calls `initialize(run)` before the fenced marker; Capture calls `append` after validation; Runner calls `watermark(final)` and `aggregate(asOfMs,maxSequence)`. Initialization conflicts on incompatible contract. Facts uses transactional run-local storage to accept a bounded batch (50 events/64 KiB), deduplicate by producer/event plus payload digest, assign sequences and return committed receipts. Exact duplicates replay receipts; changed payload conflicts atomically. New facts close at the final receipt gate while retained duplicates remain acknowledgeable. Aggregate is versioned and does not export subject rows. Metrics and receipt accounting are authoritative; logs are diagnostic. Ready requires accessible initialized run storage; failures and hot-object pressure must be measured per workload. Retention and coordinated restore must preserve acknowledged facts and retry windows.

## ReportRunner Worker

**Current host:** separate private Worker; F-004/F-005, C-005/C-006. [Source](../../workers/report/index.ts). API uses private `run(jobId)`; scheduled handler enqueues due jobs, retrieves eligible jobs and invokes the same processing. The `aggregate(runId,asOfMs,maxSequence)` method only accepts an enabled matching PoC fixture; `readSmoke` is fixture/test gated. These are not general managed report APIs. Runner claims a Catalog lease, obtains and records a Facts watermark if missing, requests the aggregate at pinned cutoff and watermark, and submits it with the lease token. Catalog, not Runner, calculates and commits the snapshot. Processing has a current 10-second budget; failure is recorded under the token and retries use pinned inputs. Timer expiry or duplicate dispatch does not cancel already-running work: fencing prevents stale settlement.

Runner keeps no authoritative data. Healthy means its runtime can process work; ready means both DO bindings and scoped configuration are usable and scheduling/kicks can reach it. Report completion/failure and durations are diagnostic; inspect job attempts, lease age, backlog and last successful snapshot. Recover by allowing eligible work to retry under a new claim; avoid unsafe manual settlement.

## Application and SDK

**Current role:** fixture Worker and SDK, not a standalone Fulcrum assignment Worker; F-001/F-003, C-001/C-002/C-004/C-007. [SDK](../../packages/sdk/index.ts), [fixture](../../workers/fixture/index.ts), [managed behavior](../../workers/fixture/managed.ts). Native Flagship is the sole assignment authority. SDK `evaluate` derives a scoped HMAC subject key, checks returned run, policy revision, window and arm, and falls back to baseline for missing or invalid eligibility. `eventId`, `exposure` and `outcome` create stable IDs and call private Capture. Application owns identity, business action, stable operation records and actual success; subject HMAC is pseudonymization, not an event signature.

Current fixture exposes managed experience and conversion HTTP paths, plus PoC, pilot and test paths gated in source. Its acknowledged exposure occurs immediately before variant behavior; it does not prove browser render or human observation. Eligible capture failure can return a retryable failure; business operation and delivery retry must remain distinct. Monitor fallback reasons and receipt failures without logging raw identity or events. Application readiness depends on the enabled experience and bindings; baseline fallback applies as specified rather than silently asserting an exposure.

**Deja is provisional:** its board must remain usable when Fulcrum is unavailable. Deja intent, Fulcrum acceptance receipt and actual render are separate facts. Agree on exposure trigger, timing, stable identifiers and payload, outbox and retry owner, retention, account scope, authorization, lost-reply reconciliation and fallback before integration. Asynchronous capture does not satisfy the current acknowledged-exposure contract by assumption. Test board availability independently.

## Conditional private Publisher

**Proposed only:** F-002, C-002/C-003/C-007. Extract solely when credential isolation, authenticated private call, app scope and rollback are qualified. API retains claim and orchestration; Publisher receives a fixed claimed app/definition/digest and returns read/create/readback observation. It must not accept arbitrary administrative requests, initialize Facts, claim Catalog intent or settle Catalog state. API submits the observation to `finishPublish` under its claim token. Current implementation instead runs provider calls inside API with its management credential.

Publisher readiness requires verified scoped credentials and reachability; redact credentials and flag payloads in logs, count provider failures, ambiguous outcomes and conflicts. Read before creating, read again after create or ambiguous response; mismatched live digest conflicts. Expiry fences Catalog settlement only: an already-issued provider HTTP request may still take effect after lease expiry. A retry must reconcile live state against the same immutable intent; no claim that fencing cancels provider effects. Define credential rotation, revocation and narrow capability enforcement before enabling this split.

## Operation sequences and states

```mermaid
sequenceDiagram
  participant O as Operator
  participant A as API
  participant C as Catalog
  participant F as Facts
  participant P as Publisher or API provider client
  participant S as Flagship management
  O->>A: publish with key and revision
  A->>C: claim immutable intent
  C-->>A: claim and lease token
  A->>F: initialize run contract
  A->>C: mark ledger initialized with token
  A->>P: execute fixed claimed intent
  P->>S: read; create if absent; read back
  S-->>P: observed definition
  P-->>A: observation or ambiguity
  A->>C: finish with token and outcome
  Note over P,S: Provider effect may outlive lease; read back on retry
```

```mermaid
sequenceDiagram
  participant App
  participant Cap as Capture
  participant Cat as Catalog
  participant Facts
  App->>Cap: append stable facts using private binding
  Cap->>Cat: managed run confirmed and initialized?
  Cat-->>Cap: scoped contract
  Cap->>Facts: append normalized hashed batch
  Facts-->>Cap: committed receipts or conflict
  Cap-->>App: receipts
  Note over App,Facts: On lost response replay identical facts; PoC fixture can resolve locally when enabled
```

```mermaid
sequenceDiagram
  participant API
  participant Cat as Catalog
  participant R as Runner
  participant F as Facts
  API->>Cat: submit durable job
  API->>R: private kick (Cron also recovers)
  R->>Cat: claim lease
  R->>F: watermark and pinned aggregate
  R->>Cat: persist watermark and complete with aggregate/token
  Cat->>Cat: compute and atomically settle snapshot/job/latest
  API->>Cat: read latest complete snapshot
```

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Publishing: claim immutable intent
  Publishing --> Confirmed: initialized and observed digest / live token
  Publishing --> Conflict: mismatched contract or provider definition
  Publishing --> Publishing: retry after ambiguity or expired lease
  Confirmed --> [*]
```

A report is submitted, claimed, pinned and completed or retried after failure/lease expiry; only a current token settles. A failed refresh preserves the prior complete snapshot. Facts receipt state is accepted once, exact replay acknowledged, changed replay conflicted; final delivery gate closes new facts while retained duplicates remain replayable. No transaction spans provider, Catalog and Facts.

## Deployment, recovery and cleanup

C-001 requires separate environment configuration, namespaces, secrets, app and binding scope. Provisioner and runtime identities are distinct. API binds Runner while Runner binds API-owned DO namespaces: stage or coordinate both deployments with admission and Cron disabled, qualify a provider-supported cyclic binding procedure, verify API-to-Runner and Runner-to-Catalog/Facts, then enable traffic and scheduling. A simple ordering is not proven. Fresh account, provider resource coverage, scopes, quotas and Flagship Beta eligibility remain open; use documented self-service provisioning where verified and retain an independent local slice if hosted prerequisites require support. See [README](../../README.md) and [pilot](../staging-pilot.md); pilot cleanup is proposed, not evidence of execution.

Moving Catalog or Facts from API requires proof of namespace/class transfer, object identity and state preservation, mixed-version and writer fencing, traffic cutover and rollback. Do not silently create a new empty namespace. Stop admission and Cron; drain work and leases; reconcile pending publication, uncertain facts and report state; preserve required redacted evidence; then retire owned flags, data, bindings and credentials with scoped readback and adjacent-run isolation. Provider-side disposal and PITR expiry are not proven by application readback. Restore tests must address acknowledged facts after the last backup; independent recovery, RPO/RTO and owners remain open. Verify publication ambiguity, replay and conflict, stale leases, managed Catalog outage, cross-run denial, Deja availability, namespace migration and restore before production qualification.
