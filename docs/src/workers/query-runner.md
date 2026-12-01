# Query Runner and report jobs

The private `cflag-report` Worker reads facts through a query adapter, passes typed aggregates to inference and [data quality checks](data-quality-check-operator.md), and commits a versioned snapshot. Its private submission method and scheduled entrypoint share a job contract. The first adapter uses per-run DO SQLite.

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

The [spec](../../implementation-spec.md#report-job) defines the first-slice schedule, fencing, watermark, and snapshot rules.
