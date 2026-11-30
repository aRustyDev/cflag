# Worker boundaries and API surfaces

## Public HTTPS and private RPC

The operator experience maps to an ordinary HTTP API. A browser or external CI system connects to a public Worker route or custom domain through `fetch(request)`. Public here means addressable over HTTPS. Admin operations still require user authentication and project/environment authorization. External automation uses scoped machine identities, and public telemetry ingress, if needed, uses a separate event endpoint and credential scope. Browser mutation requests with cookie authentication need same-origin and CSRF controls.

Private service bindings connect Workers in the same account. A caller configured with a binding can call a typed method on a named `WorkerEntrypoint`, or use binding `fetch()` if it needs HTTP semantics. A Worker can expose both a default HTTP entry point and named RPC entry points. A dedicated internal Worker can omit routes and custom domains and set `workers_dev: false` and `preview_urls: false`. An application Worker colocated with the relevant code can call an ordinary module function. [Service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) · [Named RPC entry points](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/) · [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/)

Treat configured bindings as service identities and actor information as a separate input to authorization and auditing. The public gateway verifies the user or machine token and supplies the authenticated actor to internal methods. The operator validates the requested scope and operation, and the catalog stores the actor and revision in its audit journal. Producer bindings should only grant ingestion. Report services should return bounded, project-scoped results. A DO namespace binding provides a typed stub for an instance and belongs behind the private service contract unless the owning Worker is already the authorized caller. [Workers and Durable Objects RPC](https://developers.cloudflare.com/workers/runtime-apis/rpc/)

## Roles and deployment boundaries

| Role | Authority and representative methods | Suggested initial placement |
|---|---|---|
| **API gateway** | Authenticate, enforce request scope, validate bodies, serve or proxy experiment reads, job status, and completed report snapshots | Public Worker default HTTP entry point |
| **Experiment Operator** | `createDraft`, `get`, `list`, `updateDraft`, `archive`, `validate`, `submitForApproval`, `start`, `pause`, `resume`, `stop`, `rollback`, and `requestAnalysis`. Owns user-facing experiment and analysis-plan semantics. | Named RPC or module in the control Worker with access to the catalog |
| **Flag Operator** | List and read managed Flagship apps/flags, transition enablement, validate variants and rules, preview the compiled change, publish a permitted revision, and reconcile observed state | Private control module or named RPC. This role alone receives the Flagship management credential. Give it app-scoped credentials where possible. |
| **Experiment Controller** | Coordinate feature prerequisites, holdouts and namespaces, rollout schedules, approvals, durable assignment policy, and active revision. Records desired and observed publishes and reconciles a failed or interrupted publish. Provides policy for a composed response or sticky assignment when the app needs it. | Same control Worker initially. Use the catalog DO for durable publication state. Serve decisions from the app's locally evaluated policy where possible. |
| **Collection** | Validates typed Worker events, scopes writes to a set of allowed projects/environments, acknowledges durable batches, and exposes accepted/duplicate/rejected counts | Private ingest entry point or direct call to an owning DO from a trusted app. External HTTP ingestion is an optional adapter. |
| **Query Runner / job Worker** | Accept both scheduled and explicit job requests, read facts, emit typed aggregates, run inference, and commit a snapshot. Acquires a durable lease and tracks watermarks, attempts, and cancellation. | Separate private Worker for resource isolation. Expose a narrowly scoped submission method and a scheduled entry point. |
| **Data Quality Check Operator** | CRUD and version DQC configurations, validate parameters, preview, run now, and explain findings. Persist alert state and link every finding to its input snapshot and rule revision. | Implement checks as a testable library in the analysis job and manage definitions through the Experiment Operator. A KV read-through copy can accelerate immutable config reads. The catalog owns the authoritative revision and write path. |
| **Bandit Trainer / reward processing** | Attribute versioned rewards, join features and actions, fit a policy, store diagnostics and proposed policy, and ask the controller to publish. The controller owns approval, reconciliation, and rollback. | A job kind in the analysis Worker until compute or deployment isolation justifies a separate Worker or Container. Reward capture uses the collection contract. |

An operator is a permission and ownership boundary. Several operators can share a deployment while keeping different method contracts. Keep feature rendering, ranker calls, and interleaving in the application Worker. The Flagship binding serves selection and settings. Giving every decision a controller or DO hop would reintroduce a network dependency on the assignment path.

## Publication and reconciliation

1. Write an immutable proposed policy and a publish intent to the catalog in one transaction. The intent captures revision, expected prior revision, target app and flag keys, compiled digest, actor, and idempotency key.
2. The Flag Operator fetches observed control-plane state, validates drift, and applies the computed changes. Preserve unmanaged configuration or put exclusively managed flags in their own app. The coordinator serializes cflag publications per target and records observed digest after a read-back.
3. Persist the outcome with per-flag results and mark partially published revisions for reconciliation. A retry compares observed state before writing again. Rollback republishes a previously approved desired state as a new revision.
4. The application logs the policy actually evaluated. For coordinated flags let a shared gate or versioned policy define the experiment boundary in the application. Status distinguishes accepted by the management API from observed on an application request.

The DO catalog transaction and the Flagship API write have separate commit boundaries. An intent plus reconciliation handles failures between them. Use a temporary maintenance window or one managed versioned policy for changes that must be observed together by an application. [Flagship apps and flags API](https://developers.cloudflare.com/api/resources/flagship/) · [Flag propagation](https://developers.cloudflare.com/flagship/concepts/#flag-propagation)

## Scheduled and on-demand jobs

**Use both entry points and one execution path.** A Cron Trigger calls `scheduled` to submit due refreshes, planned ramps, exports, or trainer runs. An authenticated HTTP action returns `202` with a job ID for manual refresh, report rebuild, or backfill. Private RPC submits the same job type from another Worker.

| Step | Contract |
|---|---|
| **Submit** | Resolve the actor, kind, scope, metric revision, policy revision, and requested watermark. Dedupe equivalent requests with an idempotency key. A forced refresh resolves a newer watermark or a new explicit job generation. |
| **Claim** | Atomically lease pending jobs in durable storage with attempt ID and lease expiry. Bound per-project concurrency. Short, bounded tasks may run during the scheduled invocation. |
| **Run** | Plan and execute typed queries, generate aggregates, run analysis and DQCs, then publish a complete result. Checkpoint steps that need to resume or retry. Use Workflows for long or multistep jobs as needed. Store large intermediates outside the orchestration step and pass an object reference. |
| **Publish** | Save immutable snapshot metadata and results, then atomically advance the latest pointer if this snapshot is still relevant and no newer snapshot has superseded it. Keep the previous complete snapshot readable. |
| **Recover or cancel** | Retry transient faults within a budget. Redirect invalid plans or incompatible schemas to an explicit failure state. Check cancellation between statements or pages and call an external adapter's cancellation method if provided. Recover abandoned leases. |

For volume that fits a bounded analysis invocation, a catalog-backed job registry and scheduled recovery are sufficient. Workflows can provide durable retries and wait states for more complex jobs. Queues can provide at-least-once delivery for ingestion or dispatch when bursts or backpressure justify an extra service. Browser requests normally start or inspect a job and read a completed report. [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [Workflows](https://developers.cloudflare.com/workflows/) · [Queues delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)
