# Data flows

## Publication and ingestion

1. The control Worker records an immutable publication intent in the catalog and initializes the run's fact DO before publishing the compiled rule to Flagship.
2. The application evaluates the flag through its binding. It submits an exposure through the capture RPC after validating the returned policy and before entering the selected experience. A qualifying action produces a separate outcome.
3. The capture service routes to the initialized run. The fact DO validates the run contract, deduplicates delivery, and acknowledges after commit. Flag-evaluation and capture telemetry use the [operations path](../../capabilities/collection.md#what-to-capture-and-why).

See the [publication flow](../../workers/experiment-controller.md#publication-and-reconciliation) and the [collection contract](../../capabilities/collection.md#acceptance-and-routing).

## Reporting and reads

1. Cron and on-demand requests submit durable jobs into the catalog. The runner claims a job and pins the input cutoff and fact watermark.
2. The fact DO resolves attribution at that watermark and returns typed aggregates. The statistics engine computes results and checks from those inputs.
3. The catalog stores the completed snapshot and advances the latest pointer if the result is still current. The authenticated API reads completed snapshots. Optional caches use the versioned keys described in the [schema contract](schemas.md).

See the [report runner](../../workers/query-runner.md#scheduled-and-on-demand-jobs) and the [v1 report contract](../../../implementation-spec.md#report-job).

## Sharding and exports

If one run needs multiple objects, keep a stable shard mapping per run and route by the analysis unit, or by cluster for a cluster experiment. Keep a unit's exposures and outcomes together before creating additive summaries. Merge sums and cross-products only after each unit is resolved. A shared store supports full-distribution scans and joins that span those shards. For archived facts, page by durable ingest sequence or another unique cursor, write deterministic batches, track a committed export watermark per shard, and retain local data until the destination confirms the batch. Replay duplicates by event ID and represent corrections explicitly.

See [store selection](../stores.md#does-cflag-need-a-warehouse) and [capacity estimates](../estimates.md) for when to add shards or a shared query store.
