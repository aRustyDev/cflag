# Implementation spec for Flagship A/B testing

This is the first shippable backend slice of [cflag](README.md). An operator publishes one fixed A/B run to Flagship. An application Worker evaluates the flag and records exposures and conversions. SQLite in a Durable Object stores those facts. A private Worker uses the same report code for an on-demand API and a Cron Trigger.

## Scope and defaults

| Decision | First implementation |
|---|---|
| Deployment | Workers Paid, one configured project/environment and one Flagship app per deployment. Development and staging use separate namespaces and app IDs. |
| Assignment | Two arms, `control` and `treatment`, with 50/50 allocation among enrolled users. Coverage defaults to 100% and accepts an even integer from 2 to 100. |
| Identity | One stable, application-owned user ID. The SDK derives a project/environment-scoped HMAC identifier using a secret fixed for the run, and uses it for both Flagship bucketing and event attribution. |
| Metric | One named binary conversion per run. A unit converts on its first qualifying outcome within a configurable attribution window. |
| Timing | Fixed UTC enrollment start and end. Default attribution window of 24 hours, a one-hour delivery grace period, and 15-minute report refresh slots. |
| Reporting | First-exposure attribution, per-arm counts and rates, absolute lift in percentage points, an uncertainty interval for the designated final analysis, and SRM/crossover checks. |
| Storage | A catalog SQLite DO per project/environment and a fact SQLite DO per run. The per-run DO is the query store for this slice. |

The operator interface is the HTTP API. The application fixture exercises both variant behavior and a real server-side conversion. The MVP requires backend work only.

## Feature List traceability

The [cflag feature guides](src/features/README.md) describe this slice. The [GrowthBook Feature List](parity/README.md) describes the complete parity target. Each row below defines the portion of its feature IDs required by this spec. Phase acceptance uses the dependency interfaces in the table. The broader capabilities remain in the inventory until separately implemented and verified.

| Feature IDs | Required MVP behavior | Prerequisite slice |
|---|---|---|
| [P01, P02, P06, P07, P16](parity/platform.md) | One configured project/environment, Access-authenticated admin, versioned HTTP and idempotent writes, actor-attributed publish audit, and isolated local and staging deployments. | Provision the catalog and bindings before wiring authentication or publish state. |
| [F01, F02, F03, F04, F07, F08](parity/flags.md) | One managed JSON flag per run, generated ordered rollout rules, native evaluation details, one published revision, and idempotent create and read-back reconciliation. | Stable flag and targeting key, persisted revision and audit, and initialized fact storage before publish. |
| [D01, D02](parity/data.md) and [I01](parity/sdk-and-agents.md) | A Workers SDK for evaluation, acknowledged exposure and separate outcome capture, plus scoped append-only SQLite facts and atomic retry deduplication. | Native evaluation and isolated bindings feed the versioned capture contract. |
| [E01, E02, E03](parity/experiments.md) | A fixed two-arm run from draft through enrollment and finalization, plus one report runner shared by Cron and on-demand requests. | Native rules and tracked exposures for E01. Durable facts and catalog job state for E02. Publish audit and immutable timing for the initial E03 lifecycle. |
| [D18](parity/data.md) and [S01, S11–S13, S24](parity/statistics.md) | First-exposure, fixed-window binary conversion with maturity, final confidence interval, SRM, and crossover counts. | Versioned fact inputs, a fixed watermark, and confirmed allocation. |
| [D04](parity/data.md), [S14](parity/statistics.md), and [P18](parity/platform.md) | Structured evaluation rejections and capture counters, job attempts and recovery, and a measured pilot operating envelope. | Observed binding result and configured run identity, plus job and fact visibility. |

Flag and experiment authoring UI, arbitrary targeting, manual approvals and rollback, mutable allocation, holdouts and interleaving, Bayesian and sequential reports, advanced metric types, and historical analysis follow their own Feature List rows. The pilot logs mismatched evaluations at the SDK boundary. Full S14 reporting requires observed variation and revision evidence in reportable diagnostics plus the broader E03 revision lifecycle.

## Deployables and binding contract

| Component | Entrypoints and bindings |
|---|---|
| `cflag-api` | Authenticated default `fetch` for admin requests, private named `Capture` RPC for the application, and exported SQLite-backed classes `ExperimentCatalog` and `ExperimentFacts`. Bind `CATALOG`, `FACTS`, and `REPORT_RUNNER`. The Flagship management token is a secret on this Worker. |
| `cflag-report` | Private named `ReportRunner` RPC for immediate job dispatch, plus the `scheduled` handler. Bind `CATALOG` and `FACTS` to the classes exported by `cflag-api`. This is a trusted internal consumer of the report methods. |
| Application Worker | Bind `FLAGS` to the deployment's Flagship app and `CFLAG_CAPTURE` to the named `Capture` RPC. It holds the subject HMAC secret. Calls to the management API belong to `cflag-api`. |

The regular application Worker has access to the capture entrypoint only. Capture derives project, environment, and producer from deployment configuration and scopes every write to an initialized run. Use deterministic DO names such as `catalog/<project>/<environment>` and `facts/<project>/<environment>/<runId>`. Keep the report Worker without public routes, Workers.dev, or preview URLs. Protect admin HTTPS with Cloudflare Access and validate the JWT signature, issuer, audience, and expiry in the Worker. The Access identity is the audit actor. Return `Cache-Control: no-store` on admin responses. [Named RPC entrypoints](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/) · [Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

Use TypeScript and the `cf` CLI with programmatic configuration. Declare the two DO classes with `exports.durableObject({ storage: "sqlite" })`. Reserve stable deployed Worker and DO class names. Suggested ownership is `workers/api/`, `workers/report/`, and `packages/sdk/`. Implement the Experiment Operator and Flag Operator as modules inside `cflag-api`. The report Worker orchestrates the query; Catalog calls the pure TypeScript statistics module during snapshot settlement. A future transfer of computation requires an owned compatibility and migration decision. Keep shared wire schemas and the numerical input contract independent of Worker bindings. [Cloudflare programmatic configuration](https://developers.cloudflare.com/cf/projects/cloudflare-config/)

~~~mermaid
sequenceDiagram
    participant Admin as Admin client
    participant API as cflag-api
    participant Cat as ExperimentCatalog DO
    participant FS as Flagship
    participant App as Application Worker
    participant Facts as ExperimentFacts DO
    participant Job as cflag-report

    Admin->>API: Publish immutable run
    API->>Cat: Persist publish intent and audit
    API->>Facts: Initialize run contract
    API->>Cat: Mark ledger initialized with lease token
    API->>FS: Publish rules and verify definition
    API->>Cat: Confirm observed digest
    App->>FS: Evaluate with stable targetingKey
    App->>API: Append exposure via Capture RPC
    API->>Cat: Check confirmed and initialized managed run
    API->>Facts: Commit exposure
    API-->>App: Acknowledge durable acceptance
    App->>API: Append conversion via Capture RPC
    API->>Cat: Check confirmed and initialized managed run
    API->>Facts: Commit conversion
    alt On demand
        Admin->>API: Request report refresh
        API->>Cat: Submit job
        API->>Job: Kick job
    else Cron
        Job->>Cat: Submit due jobs and pick up retries
    end
    Job->>Cat: Claim job (phase and cutoff fixed at submission)
    alt Watermark already pinned
        Job->>Job: Reuse pinned watermark
    else Watermark missing
        Job->>Facts: Obtain watermark
        Job->>Cat: Persist watermark with lease token
        Cat-->>Job: Accepted or rejected
        Note over Job: Stop before aggregate if rejected
    end
    Job->>Facts: Read aggregate at pinned cutoff and watermark
    Job->>Cat: Submit aggregate with token
    Cat->>Cat: Compute statistics and atomically settle snapshot, job and latest
~~~

## Admin API and run contract

All times are UTC epoch milliseconds. Server-generated IDs are opaque. Validate request bodies with a shared runtime schema. Mutation requests require an `Idempotency-Key` scoped to the actor and operation. The same key and canonical body replay a completed operation. A transient publish error leaves the operation eligible for retry with the same key. A different body with the same key returns `409`. Create-draft and on-demand report submissions store the resource and idempotency result in the same catalog transaction.

| Endpoint | Request and response |
|---|---|
| `POST /v1/runs` | Create a draft from `flagKey`, `startsAtMs`, `endsAtMs`, `coveragePct`, `conversionEvent`, `attributionMs`, `deliveryGraceMs`, and `minMaturePerArm`. Return `201` with run ID, revision, validated defaults, and phase times. |
| `POST /v1/runs/{runId}/publish` | Accept the expected draft revision. Initialize fact storage, publish the matching Flagship flag, and confirm the read-back. Return the immutable revision and observed publish status. Reply `503` for retryable publish failure or `409` for a stale draft revision or conflicting live flag. |
| `GET /v1/runs/{runId}` | Return the run, desired and confirmed publish state, and schedule. Compute effective enrollment status from its time window. |
| `POST /v1/runs/{runId}/report-jobs` | Accept an empty body for a confirmed run and refresh against the current cutoff. Return `409` for a draft or unconfirmed run. Persist the job before returning `202` with `jobId` and a status URL. |
| `GET /v1/report-jobs/{jobId}` | Return job state, attempts, last public-safe reason, and snapshot ID when complete. |
| `GET /v1/runs/{runId}/reports/latest` | Return the latest complete snapshot, or `404` with `report_not_ready` until a snapshot exists. A running or failed refresh leaves the preceding snapshot readable. |

Validate positive windows and ordered boundaries. Derive `outcomesEndAtMs = endsAtMs + attributionMs` and `finalizeAtMs = outcomesEndAtMs + deliveryGraceMs`. Start with a default diagnostic threshold of 100 mature units per arm and allow a configured positive threshold. The threshold is a display and quality guardrail. Choose enrollment duration before the run based on the test's power needs. The persisted publication states are `draft`, `publishing`, `confirmed`, and `conflict`. Retryable errors retain the publishing intent and its last failure class. Enrollment state is derived from the confirmed revision and configured timestamps. Persist the actor, request key, run revision, and publication transition in an append-only audit entry in the same catalog transaction as each durable transition.

## Flagship publication and evaluation

1. Reserve a unique managed `flagKey` per run in the configured Flagship app. Store an immutable publish intent with the expected draft revision, the target flag, and a digest of the compiled definition. Initialize `ExperimentFacts` idempotently with the same run contract before any flag write.
2. Publish a JSON object flag with variants `control`, `treatment`, and `excluded`. Each value carries `{ schemaVersion, runId, policyRevision, arm, startsAtMs, endsAtMs }`. Set `excluded` as the default and map it to the baseline behavior. Use priority 1 for `control` at `coveragePct / 2`, priority 2 for `treatment` at `coveragePct`, and the same `targetingKey` rollout attribute on both rules. Keep policy revision and permitted arms immutable after publication.
3. Use the Flagship management API to create the flag. Check existing state before a create or retry. On a create conflict or lost response, read the Flagship definition and compare a digest of its key, enablement, default, variants, and ordered rules. Reuse a same-digest definition and report a conflict for a divergent one. Keep desired and confirmed digests in the catalog. A keyed publish lease serializes concurrent retries. Only its current fencing token can confirm or record a conflict in the catalog. A later retry repeats the live read-back if the first attempt lost its lease after the external write. Require confirmed publication at least 60 seconds before the configured start for the normal launch path. Mark a launch warning exactly when `confirmedAtMs > startsAtMs - 60000`; equality does not warn. Keep the original timing in all reports.
4. Configure the application with the draft's expected flag key, run ID, policy revision, and enrollment boundaries before publication. The SDK calls `FLAGS.getObjectDetails(flagKey, excludedFallback, { targetingKey })` at the experimental action. Enroll only on a successful `SPLIT` result, or `TARGETING_MATCH` for the treatment rule when coverage is 100%, whose schema version, run ID, policy revision, enrollment boundaries, returned variant, and embedded arm match that contract during `[startsAtMs, endsAtMs)`. Missing identity, evaluation errors, default or excluded values, stale or mismatched policies, and expired results follow the baseline path and increment operational counters by reason.
5. For each enrolled action, build a stable exposure event ID from the application operation ID, run ID, and the exposure kind. Await durable capture at the shared entry point, immediately before variant-specific behavior. The reference integration returns a retryable `503` if it cannot acknowledge either arm's exposure. For a retry of the same application operation, reuse the original decision, event ID, and occurrence time. The application records a conversion from its actual successful server action using the original run and subject reference. Derive a separate outcome event ID from the conversion operation ID, run ID, and outcome kind, then reuse it on capture retries. A capture retry must leave the successful business operation idempotent. This exposure definition measures acknowledged enrollment immediately before entering the experimental experience. A lost acknowledgement may leave a stored enrollment, so log capture failures even when their commit status is unknown.

Flagship documents cumulative thresholds and eventual propagation. A control-plane response confirms the write, and the SDK records the revision observed at evaluation. For v1, operators treat the managed Flagship app as owned by the publisher. [Percentage rollouts](https://developers.cloudflare.com/flagship/targeting/percentage-rollouts/) · [Flagship management API](https://developers.cloudflare.com/api/resources/flagship/) · [Object evaluation details](https://developers.cloudflare.com/flagship/binding/methods/#getobjectdetails) · [Propagation](https://developers.cloudflare.com/flagship/concepts/#flag-propagation)

## Fact storage and collection

`Capture.append(runId, events[])` accepts batches of up to 50 events and 64 KiB. A v1 event contains `schemaVersion: 1`, `eventId`, `occurredAtMs`, `kind`, `subjectKey`, and `policyRevision`. An exposure also carries `arm`. An outcome carries `conversionEvent`. The Worker supplies `producerId` from trusted configuration and resolves the run under its configured scope before selecting a fact DO. An unknown or out-of-scope run is rejected without initializing a new DO. An SDK `ExposureRef` contains `runId`, `subjectKey`, and `policyRevision` and is kept or verified by the application server. The release fixture can keep this reference in its trusted application context. Subjects, raw identities, and event bodies stay out of shared logs.

| Owner | SQLite records |
|---|---|
| Catalog DO | `runs` with a unique flag key and immutable revision after publish. `publish_intents` with desired and confirmed digests, state, lease, and fencing token. `publish_audit` with actor, request key, run revision, state transition, and timestamp. `api_idempotency` keyed by actor, action, and key. `report_jobs` with trigger, request or slot time, phase, cutoff, lease and fencing token, attempt count, and pinned input watermark. `report_snapshots` keyed by run, policy revision, engine version, phase, cutoff, and watermark, with a latest pointer per run. |
| Fact DO | `run_contract` with one immutable scope, policy, window, and metric. `facts` with `seq INTEGER PRIMARY KEY AUTOINCREMENT`, producer ID, event ID, event schema version, kind, subject key, event and receipt times, policy revision, arm or outcome type, and a canonical digest. Unique constraint on `(producer_id, event_id)`. Index by kind, subject key, event time, and sequence for attribution. |

Validate batch size and wire shape at the capture entrypoint. Validate the authoritative run, event version, payload fields, policy revision, metric or arm, and time gates in the fact DO. Include every event in a batch in one `transactionSync` operation using bounded parameterized statements. Calculate the digest from validated, normalized event fields with a deterministic order. Event receipt time is server metadata outside the digest. A repeated producer/event ID with an identical canonical digest is a duplicate success. A repeated ID with changed content is a conflict and rolls back the batch. Return insert and duplicate counts and per-event commit receipts only after commit. Each receipt contains the producer ID, event ID, and committed sequence, and remains identical on an exact retry. Reuse the same operation ID and timestamp across delivery retries. Schema setup is idempotent and versioned.

Store only exposures in the enrollment window from the matching run policy. Accept outcomes for the configured event name from `startsAtMs` through `outcomesEndAtMs` using an exclusive upper bound. Allow them to arrive before their matching exposure. Attribution happens when the report runs. Capture uses the fact DO's server time to enforce receipt limits. New facts must be received before `finalizeAtMs`. Afterward, identical retries can still acknowledge a previously stored event. Facts are immutable through report finalization and its configured retention period. Record the pilot retention period and cleanup procedure before enrollment. Automated retention follows P19. Importing historical experiments follows E13. [SQLite storage and transactions](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transactionsync) · [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/)

Record flag evaluation results and timings, exposure and outcome acknowledgement latency, capture rejection and retry counts, and report duration and failure classes. Use structured operational events keyed by deployment scope and run or flag key where available. Keep this telemetry outside the analytical fact ledger. It is used to spot instrumentation gaps and measure request overhead.

## Report job

Cron and HTTP use the **same job runner and query implementation**. Configure `*/15 * * * *` and derive the UTC slot from `controller.scheduledTime`. From each confirmed run's enrollment start until finalization, Cron enqueues one interim refresh per run and slot. At or after finalization, Cron submits one job under the run's canonical final job key. An on-demand job derives its analysis time from the time the API records its request, and may produce either phase under the same timing rules. Dispatch its kickoff via `ctx.waitUntil()` after durable submission. Cron also picks up pending or expired jobs, including a manual refresh whose first dispatch was lost.

1. Atomically claim the catalog job with an attempt number, an expiring lease, and a fencing token. Concurrent kicks can share a job record, and only the current token can advance it. Start with a two-minute lease. Retry transient failures at most three attempts total with backoff and leave a terminal failure visible. A fresh explicit request can run the report after an exhausted job.
2. At submission, set `asOfMs = min(requestOrSlotTime, outcomesEndAtMs)` and choose final phase only when the request or slot time reaches `finalizeAtMs`. Before calculating, read the fact DO's largest committed sequence (zero for an empty run) and pin it with the current lease token; the Runner stops before querying the aggregate if the Catalog rejects that update. Retries reuse the recorded phase, cutoff, and watermark. Later facts become visible to a subsequent snapshot. For final analysis, the fact DO refuses a final watermark before `endsAtMs + attributionMs + deliveryGraceMs`; at or after that boundary it closes the receipt gate. New facts are rejected at equality while retained exact duplicates remain acknowledgeable. Check that gate inside the capture transaction for new events so no later write can cross the final watermark.
3. Invoke `ExperimentFacts.aggregate(asOfMs, maxSequence)`. A synchronous SQLite query selects facts with `seq <= maxSequence`, derives the first eligible exposure per subject ordered by `occurredAtMs, seq`, and joins outcomes. Return `BinaryAggregateV1` with assigned, mature, and converted counts for each arm and a count of distinct crossover subjects. Runner submits that aggregate to Catalog with the current lease token. Catalog invokes the pure TypeScript statistics module using the run thresholds as part of snapshot settlement. Keep subject rows in the facts DO.
4. Save a complete immutable snapshot, set the job to complete, and update the latest pointer in one catalog transaction. Prioritize final over interim, then higher cutoff, then higher watermark, then higher ordered engine version. A stale attempt or older result cannot advance the pointer. Bind `engineVersion` and the run policy revision into snapshot identity. Deduplicate snapshots with identical policy revision, engine version, phase, cutoff, and watermark. An interim snapshot during grace and a final snapshot after the gate closes can share a cutoff and watermark.

Run a bounded number of jobs per Cron invocation and keep a short, tested budget for the immediate HTTP kickoff. A time-budget failure stays visible and follows the same retry policy. Benchmark the acceptance workload before increasing the experiment size. [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [Worker execution context](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)

### Query store boundary

The fact DO is the MVP query store. The report Worker consumes versioned aggregate inputs. This seam gives a future shared query-store adapter a place to return equivalent inputs without changing the statistics functions. Use parity D08 and D10 when a workload needs cross-run joins, pre-exposure covariates, historical reports, or repeated large distribution scans. Preserve identity grain, schema lineage, and cutoff semantics when adding that adapter. Evaluate a Wasm kernel only when a later statistics workload warrants it. [Storage and warehouse design](src/data/stores.md) · [Collection and data-source Feature List](parity/data.md)

## Attribution and output

- A first exposure is visible if its event time is at or before `asOfMs`. Count repeat same-arm exposures once at the subject level. Preserve all accepted events so SQL can detect subjects observed in both arms. Use the first arm for descriptive counts and mark any crossover as an integrity warning.
- For the primary metric, use only subjects whose `firstExposureMs + attributionMs <= asOfMs`. Count one conversion when an applicable outcome occurred at or after the first exposure and strictly before the subject's window closes. Include mature non-converters in the denominator and report immature counts separately.
- Report total assigned units by first arm, mature units, converters, rates, and absolute treatment-minus-control lift in percentage points. Return `null` where a denominator is zero. The SRM check uses all assigned units at the cutoff. Compute a two-sided exact binomial p-value under the 50/50 allocation, returning `null` if there are zero units. Report a warning when `p < 0.01`.
- Interim results are descriptive. For the designated final analysis, show a two-sided 95% Newcombe score interval for the absolute difference using the two Wilson intervals. Show an interval only when both arms meet the configured minimum and the launch, SRM, and crossover checks pass. Record why an interval is absent. Automatic winner selection is outside this slice. [Newcombe interval](https://pubmed.ncbi.nlm.nih.gov/9595617/) · [Data quality checks](https://docs.growthbook.io/statistics/overview#data-quality-checks)
- Every snapshot contains `runId`, `policyRevision`, `engineVersion`, `phase` (`interim` or `final`), `asOfMs`, `factWatermark`, result fields, and check statuses. Include the expected split and SRM p-value, crossover count, mature threshold and pass state per arm, launch warning, and applicable interval suppression reasons. Keep the numerical result reproducible from the versioned aggregate and run contract. Report reads use the completed snapshot.

## Delivery phases and acceptance

| Phase | Implement and verify |
|---|---|
| **PoC** | Start the local API, report Worker, and application fixture with isolated bindings (P01, P16). Prove control/treatment/excluded behavior and stable repeat assignment at 100% and partial coverage (F01, F03, F04). Verify acknowledged SQLite writes, matching observed policy revision, duplicate replay, and a deterministic aggregate (D01). |
| **Prototype** | Wire the managed run, publication intent and audit, and SDK capture (F07, F08, E01, E03, P07, D02). Simulate a lost publish acknowledgement and divergent existing flag. Verify that a stale or mismatched evaluation falls back and is counted, and that unknown scope, changed duplicate content, and out-of-window writes preserve atomicity and the run contract. Deliver an outcome before its exposure, then exercise crossover and exact time boundaries. |
| **Prototype** | Exercise the shared query and report runner (E02, S01). Use a fixture with two mature subjects per arm, one control converter, two treatment converters, and one immature treatment subject. Assert 50% versus 100% conversion, +50 percentage points, and three assigned treatment subjects. Manual and Cron inputs with identical phase, cutoff, and watermark yield identical statistics. Exercise duplicate dispatch, an expired lease, pinned-input retry, an older completion arriving last, and failed refresh with a readable prior snapshot. |
| **MVP** | Verify authenticated HTTP, persisted idempotency and actor audit, private capture and job RPC, and SDK integration (P02, P06, P07, I01). Confirm a real approved Flagship publish and native binding evaluation in a distinct staging app. Verify SRM against reference fixtures including large balanced and unbalanced counts, null rates for zero denominators, minimum data and launch gating, crossover gating, and the final interval against a numerical reference. Assert that final analysis waits for the acceptance gate, includes valid outcomes received during grace, and can supersede an interim snapshot with the same cutoff and watermark (D18, S01, S11–S13, S24). |
| **MVP** | Measure an acknowledged capture workload with up to 100,000 retained facts in one pilot run (P18). Record object size, capture latency with and without reporting, job duration, and read/write accounting. Document the tested traffic and retention envelope and the failure/retry counters used during rollout. |
| **Production expansion** | Extend permissions, audit and recovery drills, and automated privacy/retention controls (P03, P07, P18, P19). Expand lifecycle and policy operations (E03, F07, F08) and variation mismatch reporting (S14). Add generalized metrics and inference inputs (D11, D16, S02) and shared storage (D08, D10) as their workloads enter scope. |

[Local Flagship store](https://developers.cloudflare.com/changelog/post/2026-11-02-local-flag-store/) · [Local Explorer Cron testing](https://developers.cloudflare.com/workers/local-development/local-explorer/) · [Broader Worker design](src/workers/README.md) · [Data model](src/data/contracts/schemas.md)
