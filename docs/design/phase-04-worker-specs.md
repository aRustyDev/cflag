# Fulcrum Worker and component specifications

Status: phase-four draft, independent review pending. Source and accepted phase-three candidate: `70e280d607fd43806354e6ef0033a5791d1f60d5bbacadc0ace2971072485355`; current source is the implementation at that revision, and proposed production interfaces are identified below. [Seams](initial-seams.md), [decomposition](phase-03-decomposition.md), [implementation contract](../implementation-spec.md), and [configuration](../../cloudflare.config.ts) govern this design. Historical [hosted evidence](../staging-evidence.md) covers synthetic staging candidate `7bb39af` and its stated workload and configuration only. It is not qualification for this revision, production, a split Publisher, or Deja. F-001–F-008 and C-001–C-010 refer to the preserved uncommitted phase-one draft inventory, not a new acceptance claim. W-work references below retain identifiers from the preserved draft; they do not assert completion.

[Phase-five data flows](phase-05-data-inventory.md) and [permissions](phase-05-permissions.md) extend these specifications.

## Topology and capability map

```mermaid
flowchart LR
  Operator -->|Access JWT| API[API Worker]
  subgraph APIHOST[API Worker current exports]
    Capture[Capture private entrypoint]
    Catalog[Catalog DO per project/environment]
    Facts[Facts DO per run]
  end
  App[Application Worker and SDK fixture] -->|FIXTURE_OPERATIONS| Ops[FixtureOperations SQLite DO]
  App -->|Flagship binding| Flag[Native Flagship]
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

[API](#api-worker) hosts [Capture](#capture-component), [Catalog](#catalog-component) and [Facts](#facts-component); [ReportRunner](#reportrunner-worker) is separate. [Application/SDK](#application-and-sdk) is an integration role and fixture, not a general assignment service. [Publisher](#conditional-private-publisher) is a proposed conditional Worker, not an implemented entrypoint. Query, DQC and Bandit roles and Queue, Workflow, K2 and Basin components are deferred alternatives, not current Workers. C-001 describes isolated local and hosted topology; F-006/F-007 and C-008/C-009 cover operation and recovery. Existing `docs/src/workers` names describe broader design concepts, not proof that those Workers are deployed.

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

**Current host:** API Worker private `Capture` entrypoint; F-003, C-004/C-007. [Source](../../workers/api/index.ts) exports `append(runId,input,...)` and `conversionMetric(runId)`; props supply producer identity. Its fixture, benchmark, smoke and fault RPCs are explicitly gated by their corresponding configuration and are not general production contracts. `append` checks producer allowlist, and benchmark has an additional configured single-run restriction. For managed runs it synchronously reads Catalog and requires confirmed publication and ledger initialization, then normalizes and hashes facts and calls Facts. Capture’s `normalizeFacts` enforces the 1–50 event and 64 KiB serialized input bounds before hashing. Explicitly enabled matching PoC fixture runs resolve locally instead of that Catalog lookup. A Catalog outage can therefore block managed capture even if Facts is healthy.

The producer sends stable event IDs, identity-derived subject key, run/revision, event type, occurrence time and applicable metric; Facts returns durable `(producerId,eventId,sequence)` receipts or invalid, unknown-run or conflict. A lost reply is ambiguous: replay the identical event, decision and time, never repeat the business effect merely to retry delivery. Current general allowlisting is not sufficient producer/run/tenant authorization. Proposed admission must bind producer to authorized project, environment and run, with revocation and cross-run-denial tests. No cross-service signed envelope is currently provided by subject HMAC.

## Catalog component

**Current host:** API-owned `ExperimentCatalog` DO per project/environment; F-002, F-004/F-005, C-003/C-005/C-006. [Source](../../workers/api/index.ts) and [job state](../../workers/api/jobs.ts). SQLite state is authoritative for drafts, actor/action/key idempotency, publication intent and audit, ledger-initialized marker, job claims and immutable snapshots/latest. API uses `createDraft`, `getDraft`, `claimPublish`, `markLedgerInitialized`, `finishPublish`, `submitReport`, `reportJob`, and `latestReport`; Runner uses `enqueueReports`, `eligibleReports`, `claimReport` and `updateReport`. These are current internal RPC methods, not externally exposed public APIs or proof of method-level privilege enforcement.

Publication claim pins desired definition/digest, app, revision and lease token. Marker and outcome use that token; stale settlement cannot confirm. Report submission fixes phase and cutoff; claim grants the lease, and Catalog persists a missing watermark once obtained under that token; `updateReport` accepts watermark, complete aggregate or failure under the active token. Catalog computes the snapshot from the aggregate and atomically settles job, immutable snapshot and latest pointer. A failed or stale refresh leaves the last completed snapshot readable. Inference quality gates and version lineage are defined by [results](../../workers/report/results.ts) and [implementation contract](../implementation-spec.md). Ready means its scoped storage and required schema are available; monitor claim failures, stuck leases and snapshot migration. Recovery must reconcile intent, leases and latest pointers with Facts and provider state.

## Facts component

**Current host:** API-owned `ExperimentFacts` DO per scoped run; F-003–F-005, C-004/C-006. [Source](../../workers/api/facts.ts). API publisher calls `initialize(run)` before the fenced marker; Capture calls `append` after validation; Runner calls `watermark(final)` and `aggregate(asOfMs,maxSequence)`. Initialization conflicts on incompatible contract. Facts uses transactional run-local storage to accept a batch, deduplicate by producer/event plus payload digest, assign sequences and return committed receipts. Direct `Facts.append` begins its storage transaction without applying Capture’s batch count or byte limits; namespace binding holders are trusted internal callers, so those bounds must not be attributed to Facts or assumed for direct callers. Exact duplicates replay receipts; changed payload conflicts atomically. New facts close at the final receipt gate while retained duplicates remain acknowledgeable. Aggregate is versioned and does not export subject rows. Metrics and receipt accounting are authoritative; logs are diagnostic. Ready requires accessible initialized run storage; failures and hot-object pressure must be measured per workload. Retention and coordinated restore must preserve acknowledged facts and retry windows.

## ReportRunner Worker

**Current host:** separate private Worker; F-004/F-005, C-005/C-006. [Source](../../workers/report/index.ts). API uses private `run(jobId)`; scheduled handler enqueues due jobs, retrieves eligible jobs and invokes the same processing. The `aggregate(runId,asOfMs,maxSequence)` method only accepts an enabled matching PoC fixture; `readSmoke` is fixture/test gated. These are not general managed report APIs. Submission fixes the phase and cutoff. Runner claims a Catalog lease, obtains a Facts watermark if missing, then persists it under the claim token. If that update is rejected, Runner stops before requesting the aggregate; otherwise it requests the aggregate at the fixed cutoff and persisted watermark and submits it with the lease token. Catalog, not Runner, calculates and commits the snapshot. Processing has a current 10-second budget; failure is recorded under the token and retries use pinned inputs. Failed attempts retry after 30 seconds and then 60 seconds; failure after the third attempt is terminal. Timer expiry or duplicate dispatch does not cancel already-running work: fencing prevents stale settlement.

Runner keeps no authoritative data. Healthy means its runtime can process work; ready means both DO bindings and scoped configuration are usable and scheduling/kicks can reach it. Report completion/failure and durations are diagnostic; inspect job attempts, lease age, backlog and last successful snapshot. Recover by allowing eligible work to retry under a new claim; avoid unsafe manual settlement.

## Application and SDK

**Current role:** fixture Worker and SDK, not a standalone Fulcrum assignment Worker; F-001/F-003, C-001/C-002/C-004/C-007. [SDK](../../packages/sdk/index.ts), [fixture](../../workers/fixture/index.ts), [managed behavior](../../workers/fixture/managed.ts). Native Flagship is the sole assignment authority. SDK `evaluate` derives a scoped HMAC subject key, checks returned run, policy revision, window and arm, and falls back to baseline for missing or invalid eligibility. `eventId`, `exposure` and `outcome` create stable IDs and call private Capture. Application owns identity, business action, stable operation records and actual success; subject HMAC is pseudonymization, not an event signature.

Current fixture exposes managed experience and conversion HTTP paths, plus PoC, pilot and test paths gated in source. Its configured bindings include `FIXTURE_OPERATIONS` to its own SQLite DO, native `FLAGS`, `CFLAG_CAPTURE` and the second/unauthorized capture test bindings, `CFLAG_ADMIN`, and an optional benchmark binding, plus scoped configuration and subject secret. The existence of a binding does not enable a route: PoC, test, local admin and benchmark handlers have distinct gates in the fixture source. Its acknowledged exposure occurs immediately before variant behavior; it does not prove browser render or human observation. Eligible capture failure can return a retryable failure; business operation and delivery retry must remain distinct. Monitor fallback reasons and receipt failures without logging raw identity or events. Application readiness depends on the enabled experience and bindings; baseline fallback applies as specified rather than silently asserting an exposure.

**FixtureOperations state:** the fixture-owned `FixtureOperations` SQLite DO is bound as `FIXTURE_OPERATIONS`. Managed operations reserve stable operation ID and input digest with a stored record, reject conflicting reuse, and record business-effect completion and capture-skip markers for replay. See [implementation](../../workers/fixture/managed.ts). PoC operation helpers use Catalog instead; do not merge those authorities. Retain the fixture records for the supported replay and reconciliation window; no production retention guarantee or coordinated restore is established. Loss or rollback of this DO can break stable replay and cause duplicate or uncertain effects even if Facts survives. Drain and reconcile fixture operations, restore them consistently with Facts and business state, and verify retries before admission; delete only after the required retry window and scoped cleanup checks.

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
  P->>S: read, create if absent, read back
  S-->>P: observed definition
  P-->>A: observation or ambiguity
  A->>C: finish with token and outcome
  Note over P,S: Provider effect may outlive lease, read back on retry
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
  Note over App,Facts: On lost response replay identical facts, PoC fixture can resolve locally when enabled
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
  alt Watermark already pinned
    R->>R: reuse pinned watermark
  else Watermark missing
    R->>F: obtain watermark
    R->>Cat: persist watermark with token
    Cat-->>R: accepted or rejected
    Note over R: Stop before aggregation if rejected
  end
  R->>F: aggregate at fixed cutoff and watermark
  R->>Cat: complete with aggregate/token
  Cat->>Cat: compute and atomically settle snapshot/job/latest
  API->>Cat: read latest complete snapshot
```

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Publishing: claim immutable intent
  Publishing --> Confirmed: confirmed
  Publishing --> Conflict: conflict
  Publishing --> Publishing
  Confirmed --> [*]
```

A report is submitted, claimed, pinned and completed or retried after failure/lease expiry; only a current token settles. A failed refresh preserves the prior complete snapshot. Facts receipt state is accepted once, exact replay acknowledged, changed replay conflicted; final delivery gate closes new facts while retained duplicates remain replayable. No transaction spans provider, Catalog and Facts.

## Per-flow decision paths

Publication (W-004, W-005, W-012, W-019):

```mermaid
flowchart TD
  A[Authorized publish] --> B[Claim fixed intent]
  B --> C{Initialize Facts}
  C -->|conflict| X[Settle conflict under token]
  C -->|success| D{Mark initialized under token}
  D -->|rejected| E[Stop and reconcile]
  D -->|accepted| F[Read or create and read back flag]
  F --> G{Observed digest matches}
  G -->|yes| H[Fenced confirmation]
  G -->|no| X
  F -->|ambiguous| E
  E --> I[Retry same intent after readback]
```

Capture and action (W-002, W-003, W-006, W-007, W-014):

```mermaid
flowchart TD
  A[Stable operation and native evaluation] --> B{Eligible decision}
  B -->|no| C[Baseline]
  B -->|yes| D[Reserve operation and append exposure]
  D --> E{Receipt}
  E -->|acknowledged| F[Perform variant behavior once]
  E -->|lost or failed| G[Replay identical fact; do not repeat effect]
  F --> H[Capture actual successful outcome]
```

Report (W-008, W-009, W-010, W-011, W-013):

```mermaid
flowchart TD
  A[Submit job with fixed phase and cutoff] --> B[Claim lease]
  B --> C{Watermark pinned}
  C -->|no| D[Obtain Facts watermark]
  D --> E{Persist with token}
  E -->|rejected| F[Stop stale attempt]
  E -->|accepted| G[Compute aggregate at cutoff and watermark]
  C -->|yes| G
  G --> H{Fenced completion}
  H -->|accepted| I[Catalog computes and commits snapshot]
  H -->|stale| F
  G -->|failure| J[Retry after 30 or 60 seconds; terminal after third failure]
```

Recovery and retirement (W-017, W-018, W-020–W-023):

```mermaid
flowchart TD
  A[Stop admission and schedule] --> B[Drain jobs and requests]
  B --> C[Reconcile provider, receipts, fixture operations and leases]
  C --> D{State and replay verified}
  D -->|no| E[Hold and restore or reconcile]
  D -->|yes| F[Retire scoped data, flags, bindings and credentials]
  F --> G[Verify scope and adjacent isolation]
```

W-001 and W-015–W-016 cover local topology, hosted qualification and measured pilot; W-024 retains the deferred shared-query feasibility work. The preserved snapshot also contains the complete W-001–W-024 mapping and its linked issues.

## Deployment, recovery and cleanup

C-001 requires separate environment configuration, namespaces, secrets, app and binding scope. Provisioner and runtime identities are distinct. API binds Runner while Runner binds API-owned DO namespaces: stage or coordinate both deployments with admission and Cron disabled, qualify a provider-supported cyclic binding procedure, verify API-to-Runner and Runner-to-Catalog/Facts, then enable traffic and scheduling. A simple ordering is not proven. Fresh account, provider resource coverage, scopes, quotas and Flagship Beta eligibility remain open; use documented self-service provisioning where verified and retain an independent local slice if hosted prerequisites require support. See [README](../../README.md) and [pilot](../staging-pilot.md); pilot cleanup is proposed, not evidence of execution.

Moving Catalog or Facts from API requires proof of namespace/class transfer, object identity and state preservation, mixed-version and writer fencing, traffic cutover and rollback. Do not silently create a new empty namespace. Stop admission and Cron; drain work and leases; reconcile pending publication, uncertain facts and report state; preserve required redacted evidence; then retire owned flags, data, bindings and credentials with scoped readback and adjacent-run isolation. Provider-side disposal and PITR expiry are not proven by application readback. Restore tests must address acknowledged facts after the last backup; independent recovery, RPO/RTO and owners remain open. Verify publication ambiguity, replay and conflict, stale leases, managed Catalog outage, cross-run denial, Deja availability, namespace migration and restore before production qualification.

<!-- OBS-v1 -->
## Worker observability acceptance

Each active role inherits the stage-specific signal contract and operation proof. Embedded work uses the serving host. Preserve explicitly disabled roles and document their activation gate. See [Fulcrum OBS-v1](observability.md#task-observe).
