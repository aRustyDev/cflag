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

The API is the first operator interface. The integration fixture provides an application action that uses the variant and a subsequent server-side conversion. Ramps, changes to allocation mid-run, segment analysis, bandits, holdouts, and interleaving are later capabilities.

## Deployables and binding contract

| Component | Entrypoints and bindings |
|---|---|
| `cflag-api` | Authenticated default `fetch` for admin requests, private named `Capture` RPC for the application, and exported SQLite-backed classes `ExperimentCatalog` and `ExperimentFacts`. Bind `CATALOG`, `FACTS`, and `REPORT_RUNNER`. The Flagship management token is a secret on this Worker. |
| `cflag-report` | Private named `ReportRunner` RPC for immediate job dispatch, plus the `scheduled` handler. Bind `CATALOG` and `FACTS` to the classes exported by `cflag-api`. This is a trusted internal consumer of the report methods. |
| Application Worker | Bind `FLAGS` to the deployment's Flagship app and `CFLAG_CAPTURE` to the named `Capture` RPC. It holds the subject HMAC secret. Calls to the management API belong to `cflag-api`. |

The regular application Worker has access to the capture entrypoint only. Capture derives project, environment, and producer from deployment configuration and scopes every write to an initialized run. Use deterministic DO names such as `catalog/<project>/<environment>` and `facts/<project>/<environment>/<runId>`. Keep the report Worker without public routes, Workers.dev, or preview URLs. Protect admin HTTPS with Cloudflare Access and validate the JWT signature, issuer, audience, and expiry in the Worker. The Access identity is the audit actor. Return `Cache-Control: no-store` on admin responses. [Named RPC entrypoints](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/) · [Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

Use TypeScript and the `cf` CLI with programmatic configuration. Declare the two DO classes with `exports.durableObject({ storage: "sqlite" })`. Reserve stable deployed Worker and DO class names. Suggested ownership is `workers/api/`, `workers/report/`, and `packages/sdk/`, with pure schemas and numerical functions shared as modules. [Cloudflare programmatic configuration](https://developers.cloudflare.com/cf/projects/cloudflare-config/)

~~~mermaid
sequenceDiagram
    participant Admin as Admin client
    participant API as cflag-api
    participant FS as Flagship
    participant App as Application Worker
    participant Facts as ExperimentFacts DO
    participant Job as cflag-report

    Admin->>API: Publish immutable run
    API->>Facts: Initialize run contract
    API->>FS: Publish native rollout rules
    App->>FS: Evaluate with stable targetingKey
    App->>Facts: Record exposure via Capture RPC
    Facts-->>App: Durable acceptance
    App->>Facts: Record conversion via Capture RPC
    Admin->>API: Request report refresh
    API->>Job: Kick durable job
    Job->>Facts: Read aggregates at frozen watermark
    Job->>API: Persist snapshot through catalog binding
~~~

## Admin API and run contract

All times are UTC epoch milliseconds. Server-generated IDs are opaque. Validate request bodies with a shared runtime schema. Mutation requests require an `Idempotency-Key` scoped to the actor and operation. The same key and canonical body replay a completed operation. A transient publish error leaves the operation eligible for retry with the same key. A different body with the same key returns `409`.

| Endpoint | Request and response |
|---|---|
| `POST /v1/runs` | Create a draft from `flagKey`, `startsAtMs`, `endsAtMs`, `coveragePct`, `conversionEvent`, `attributionMs`, `deliveryGraceMs`, and `minMaturePerArm`. Return `201` with run ID, revision, validated defaults, and phase times. |
| `POST /v1/runs/{runId}/publish` | Accept the expected draft revision. Initialize fact storage and publish the matching Flagship flag. Return the immutable revision and observed publish status. Reply `503` for a retryable publish failure and retain the intent. |
| `GET /v1/runs/{runId}` | Return the run, desired and confirmed publish state, and schedule. Compute effective enrollment status from its time window. |
| `POST /v1/runs/{runId}/report-jobs` | Accept an empty body for a confirmed run and refresh against the current cutoff. Return `409` for a draft or unconfirmed run. Persist the job before returning `202` with `jobId` and a status URL. |
| `GET /v1/report-jobs/{jobId}` | Return job state, attempts, last public-safe reason, and snapshot ID when complete. |
| `GET /v1/runs/{runId}/reports/latest` | Return the latest complete snapshot, or `404` with `report_not_ready` until a snapshot exists. A running or failed refresh leaves the preceding snapshot readable. |

Validate positive windows and ordered boundaries. Derive `outcomesEndAtMs = endsAtMs + attributionMs` and `finalizeAtMs = outcomesEndAtMs + deliveryGraceMs`. Start with a default diagnostic threshold of 100 mature units per arm and allow a configured positive threshold. The threshold is a display and quality guardrail. Choose enrollment duration before the run based on the test's power needs.

## Flagship publication and evaluation

1. Reserve a unique managed `flagKey` per run in the configured Flagship app. Store an immutable publish intent with the expected draft revision, the target flag, and a digest of the compiled definition. Initialize `ExperimentFacts` idempotently with the same run contract before any flag write.
2. Publish a JSON object flag with variants `control`, `treatment`, and `excluded`. Each value carries `{ schemaVersion, runId, policyRevision, arm, startsAtMs, endsAtMs }`. Set `excluded` as the default and map it to the baseline behavior. Use priority 1 for `control` at `coveragePct / 2`, priority 2 for `treatment` at `coveragePct`, and the same `targetingKey` rollout attribute on both rules. Keep policy revision and permitted arms immutable after publication.
3. Use the Flagship management API to create the flag. Check existing state before a create or retry. On a create conflict or lost response, read the Flagship definition and compare a digest of its key, enablement, default, variants, and ordered rules. Reuse a same-digest definition and report a conflict for a divergent one. Keep desired and confirmed digests in the catalog. A keyed publish lease serializes concurrent retries. Require confirmed publication at least 60 seconds before the configured start for the normal launch path. If confirmation arrives after that boundary, mark a launch warning for operator review and keep the original timing in all reports.
4. Configure the application with the run's managed flag key before publication. The SDK calls `FLAGS.getObjectDetails(flagKey, excludedFallback, { targetingKey })` only at the experimental action. Validate result version, identity, variant, assignment reason, arm mapping, and time window. Enroll only a successful `SPLIT` result with a matching control/treatment object during `[startsAtMs, endsAtMs)`. Missing identity, errors, default, excluded, or expired results follow the baseline path and enter operational counters. The time window in the evaluated policy lets an expired revision fall back at the edge.
5. For each enrolled action, build a stable exposure event ID from the application operation ID and run ID. Await durable capture at the shared entry point, immediately before variant-specific behavior. The reference integration returns a retryable `503` if it cannot acknowledge either arm's exposure. On retry, reuse the event ID and original occurrence time. The application records a conversion from its actual successful server action using the original run and subject reference. Give the conversion its own stable event ID derived from that business operation and reuse it on capture retries. A capture retry must leave the successful business operation idempotent. This exposure definition measures acknowledged enrollment immediately before entering the experimental experience. A lost acknowledgement may leave a stored enrollment, so log capture failures even when their commit status is unknown.

Flagship documents cumulative thresholds and eventual propagation. A control-plane response confirms the write, and the SDK records the revision observed at evaluation. For v1, operators treat the managed Flagship app as owned by the publisher. [Percentage rollouts](https://developers.cloudflare.com/flagship/targeting/percentage-rollouts/) · [Flagship management API](https://developers.cloudflare.com/api/resources/flagship/) · [Object evaluation details](https://developers.cloudflare.com/flagship/binding/methods/#getobjectdetails) · [Propagation](https://developers.cloudflare.com/flagship/concepts/#flag-propagation)

## Fact storage and collection

`Capture.append(runId, events[])` accepts batches of up to 50 events and 64 KiB. An event contains `eventId`, `occurredAtMs`, `kind`, `subjectKey`, and `policyRevision`. An exposure also carries `arm`. An outcome carries `conversionEvent`. The Worker supplies `producerId` from trusted configuration. An SDK `ExposureRef` contains `runId`, `subjectKey`, and `policyRevision` and is kept or verified by the application server. The release fixture can keep this reference in its trusted application context. Subjects, raw identities, and event bodies stay out of shared logs.

| Owner | SQLite records |
|---|---|
| Catalog DO | `runs` with a unique flag key and immutable revision after publish. `publish_intents` with digest, state, and lease. `api_idempotency` keyed by actor, action, and key. `report_jobs` with time cutoff, lease/fencing token, attempt count, and pinned input watermark. `report_snapshots` keyed by run, analysis version, cutoff, maturity, and watermark, with a latest pointer per run. |
| Fact DO | `run_contract` with one immutable scope, policy, window, and metric. `facts` with `seq INTEGER PRIMARY KEY AUTOINCREMENT`, producer ID, event ID, kind, subject key, event and receipt times, policy revision, arm or outcome type, and a canonical digest. Unique constraint on `(producer_id, event_id)`. Index by kind, subject key, event time, and sequence for attribution. |

Validate contracts before any write. Include every event in a batch in one `transactionSync` operation using bounded parameterized statements. A repeated producer/event ID with an identical canonical digest is a duplicate success. A repeated ID with changed content is a conflict and rolls back the batch. Return insert and duplicate counts only after commit. Reuse the same operation ID and timestamp across delivery retries. Schema setup is idempotent and versioned.

Store only exposures in the enrollment window from the matching run policy. Accept outcomes for the configured event name from `startsAtMs` through `outcomesEndAtMs` using an exclusive upper bound. Allow them to arrive before their matching exposure. Attribution happens when the report runs. Capture uses the fact DO's server time to enforce receipt limits. New facts must be received before `finalizeAtMs`. Afterward, identical retries can still acknowledge a previously stored event. Facts are immutable through report finalization and its configured retention period. Automatic retention cleanup and historical import are follow-up work. [SQLite storage and transactions](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transactionsync) · [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/)

## Report job

Cron and HTTP use the **same job runner and query implementation**. Cron uses `controller.scheduledTime` in UTC for the current 15-minute slot. It enqueues one refresh for each due confirmed run, plus a final job when its eligibility time has passed. Deduplicate Cron jobs by run and slot or by the final job key. An on-demand job derives its analysis time from the time the API records its request. Its kickoff is dispatched via `ctx.waitUntil()` after durable submission. Cron also picks up pending or expired jobs, including a manual refresh whose first dispatch was lost.

1. Atomically claim the catalog job with an attempt number, an expiring lease, and a fencing token. Concurrent kicks can share a job record, and only the current token can advance it. Start with a two-minute lease. Retry transient failures at most three attempts total with backoff and leave a terminal failure visible. A fresh explicit request can run the report after an exhausted job.
2. On the first attempt, set `asOfMs = min(requestOrSlotTime, outcomesEndAtMs)`. Determine whether this is the final analysis from the actual request or slot time relative to `finalizeAtMs`. Read the fact DO's largest sequence and durably pin that watermark before calculating. Retry with the pinned cutoff and watermark. Facts arriving later become visible to the next snapshot. For the final job, obtain the watermark after the fact acceptance gate has closed.
3. Invoke `ExperimentFacts.aggregate(asOfMs, maxSequence)`. A synchronous bounded SQLite query selects facts with `seq <= maxSequence`. It derives one first eligible exposure per subject ordered by `occurredAtMs, seq`, joins matching outcomes, and returns counts rather than subject rows. Give the job one aggregation for all of its diagnostics and metric inputs. TypeScript computes statistical values outside the fact DO.
4. Save a complete immutable snapshot, set the job to complete, and update the latest pointer in one catalog transaction. Prioritize final over interim, then higher cutoff, then higher watermark. A stale attempt or older result cannot advance the pointer. Bind `engineVersion` and the run policy revision into snapshot identity. Deduplicate snapshots with identical inputs and engine version.

Run a bounded number of jobs per Cron invocation and keep a short, tested budget for the immediate HTTP kickoff. A time-budget failure stays visible and follows the same retry policy. Benchmark the acceptance workload before increasing the experiment size. [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [Worker execution context](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)

## Attribution and output

- A first exposure is visible if its event time is at or before `asOfMs`. Count repeat same-arm exposures once at the subject level. Preserve all accepted events so SQL can detect subjects observed in both arms. Use the first arm for descriptive counts and mark any crossover as an integrity warning.
- For the primary metric, use only subjects whose `firstExposureMs + attributionMs <= asOfMs`. Count one conversion when an applicable outcome occurred at or after the first exposure and strictly before the subject's window closes. Include mature non-converters in the denominator and report immature counts separately.
- Report total assigned units by first arm, mature units, converters, rates, and absolute treatment-minus-control lift in percentage points. Return `null` where a denominator is zero. The SRM check uses all assigned units at the cutoff. Compute a two-sided exact binomial p-value under the 50/50 allocation, returning `null` if there are zero units. Report a warning when `p < 0.01`.
- Interim results are descriptive. For the designated final analysis, show a two-sided 95% Newcombe score interval for the absolute difference using the two Wilson intervals. Show an interval only when both arms meet the configured minimum and the launch, SRM, and crossover checks pass. Record why an interval is absent. Automatic winner selection is outside this slice. [Newcombe interval](https://pubmed.ncbi.nlm.nih.gov/9595617/) · [Data quality checks](https://docs.growthbook.io/statistics/overview#data-quality-checks)
- Every snapshot contains `runId`, `policyRevision`, `engineVersion`, `phase` (`interim` or `final`), `asOfMs`, `factWatermark`, result fields, and check statuses. Report reads use the completed snapshot. The fact DO stays out of repeated dashboard fetches.

## Implementation order and acceptance

| Step | Acceptance check |
|---|---|
| 1. Config and state | Start both cflag Workers and the fixture locally with isolated SQLite bindings. Initialize schemas twice and reload them without losing state. The report Worker remains private. |
| 2. Flagship and SDK | Use local Flagship fixtures to exercise a documented fixed split, excluded/default behavior, and the time gate. Confirm one subject receives the same arm on repetition. Verify compiled thresholds at 100% and at partial coverage. Exercise lost publish acknowledgement and divergent existing-flag cases via a fake management adapter. A staging smoke test confirms a real approved Flagship publish and the native binding in a distinct app. |
| 3. Durable facts | Replay an identical batch and observe unchanged counts. Replay the same ID with changed content and verify atomic conflict. Deliver an outcome before exposure, record a real crossover, and check enrollment, attribution, and final acceptance boundaries. |
| 4. Reporting | Use a fixture with two mature control users and two mature treatment users, one and two converters respectively, plus an immature treatment user. Assert 50% versus 100%, +50 percentage points, and three assigned treatment users. Verify SRM, null-rate and interval gating, and numerical parity against a reference fixture. |
| 5. Job execution | Trigger on-demand from the admin route and Cron from Local Explorer at a fixed UTC slot. Identical cutoff and watermark yield identical stats. Exercise duplicate dispatch, expired leases, retry with pinned inputs, older completion arriving last, and visibility of a prior complete snapshot after failure. |
| 6. Operational check | With representative batches and up to 100,000 retained facts in one pilot run, measure object size, acknowledged capture latency with and without a report running, job duration, and read/write accounting. Report the tested operating envelope before increasing pilot traffic. |

[Local Flagship store](https://developers.cloudflare.com/changelog/post/2026-11-02-local-flag-store/) · [Local Explorer Cron testing](https://developers.cloudflare.com/workers/local-development/local-explorer/) · [Broader Worker design](workers.md) · [Data model](data.md)
