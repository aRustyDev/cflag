# Query Runner and report jobs

The private `cflag-report` Worker orchestrates scheduled and on-demand jobs. Facts computes the typed aggregate; Catalog computes statistics and atomically settles snapshot, job and latest pointer. Subject rows stay in Facts. The [first-slice contract](../../implementation-spec.md#report-job) is authoritative; broader Workflows, exports and trainer jobs below are future options, not current entrypoints.

## Scheduled and on-demand jobs

| Step | Current first-slice contract |
|---|---|
| **Submit** | API or Cron submits to Catalog; submission fixes phase and cutoff. After persistence, API schedules the asynchronous Runner kick with `waitUntil` and returns `202` with the job ID without waiting for execution; the response does not prove the job started. |
| **Claim** | Runner claims the Catalog job and current lease token. |
| **Watermark** | If absent, Runner obtains the Facts watermark and persists it in Catalog under token; rejection stops the attempt before aggregation. If already pinned, reuse it. |
| **Aggregate** | Runner requests Facts aggregate at the fixed cutoff and watermark and submits it under the token. |
| **Settle** | Catalog calculates statistics and atomically settles snapshot, job and latest; a failed refresh leaves the previous complete snapshot readable. |
| **Recover** | Cron recovers pending or expired jobs; fenced retries preserve inputs and stale attempts cannot settle. |

For volume that fits a bounded analysis invocation, a catalog-backed job registry and scheduled recovery are sufficient. Workflows can provide durable retries and wait states for more complex jobs. Queues can provide at-least-once delivery for ingestion or dispatch when bursts or backpressure justify an extra service. Browser requests normally start or inspect a job and read a completed report. [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [Workflows](https://developers.cloudflare.com/workflows/) · [Queues delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)

The [spec](../../implementation-spec.md#report-job) defines the first-slice schedule, fencing, watermark, and snapshot rules.
