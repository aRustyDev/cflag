# Report generation

An operator can request a refresh for a confirmed run through the HTTP API and poll its job status. Cron submits the same analysis every 15 minutes from enrollment start until finalization and schedules the final analysis at or after finalization.

The catalog records each job before dispatch. The runner claims the job under a lease and pins the cutoff and fact watermark. Retries reuse those inputs. The fact DO supplies per-arm aggregates, and the runner publishes a complete snapshot. A prior complete report remains readable during a refresh or after a failed job.

See the [report job contract](../../implementation-spec.md#report-job), [Query Runner](../workers/query-runner.md), and [reporting data flow](../data/contracts/flows.md#reporting-and-reads). Parity scope covers [E02](../../parity/experiments.md) and [S01](../../parity/statistics.md) as defined by the spec.
