# Query Runner seams and count

**12 concrete runner files plus one abstract base** are visible in the public `packages/back-end/src/queryRunners` listing reviewed on 2026-11-30. These are workload types. A single run may submit a graph of several SQL statements. In the reviewed `integrations` directory, **14 named source integration files plus the common SQL base** represent a separate seam. Aliases and dialect helpers are outside that count. The counts cover the public repository directories. [Runner directory](https://github.com/growthbook/growthbook/tree/main/packages/back-end/src/queryRunners) · [Integration directory](https://github.com/growthbook/growthbook/tree/main/packages/back-end/src/integrations)

| Workload | Concrete classes in the reviewed directory |
|---|---|
| Experiment and report refresh | `ExperimentResultsQueryRunner`, `ExperimentReportQueryRunner`, `SafeRolloutResultsQueryRunner` |
| Incremental experiment refresh | `ExperimentIncrementalRefreshQueryRunner`, `ExperimentIncrementalRefreshExploratoryQueryRunner` |
| Metric and population work | `MetricAnalysisQueryRunner`, `LegacyMetricAnalysisQueryRunner`, `PopulationDataQueryRunner`, `AggregatedFactTableQueryRunner` |
| Exploration and discovery | `DimensionSlicesQueryRunner`, `PastExperimentsQueryRunner`, `ProductAnalyticsExplorationQueryRunner` |

The named source integrations are Adobe Experience Platform, Athena, BigQuery, ClickHouse, Databricks, Google Analytics, Mixpanel, Microsoft SQL Server, MySQL, PostgreSQL, Presto, Redshift, Snowflake, and Vertica.

1. **Workflow lifecycle**. The base `QueryRunner` defines hooks for permission checks, query start, analysis, reading the latest parent model, and updating it. The common machinery tracks dependent queries, concurrency, reuse of recent queries, heartbeat, external query IDs where supported, status, and cancellation.
2. **Workload planning**. A concrete runner binds experiment or report settings to query steps. The experiment runner can build units and metric queries separately according to source capabilities. Reports reuse the experiment queries and persist results on a different parent model.
3. **Dialect and execution**. `SourceIntegrationInterface` defines source capabilities, methods that produce SQL or fetch results, and optional schema inspection and cost estimates. Integrations handle warehouse-specific execution and query behavior.
4. **Analysis output**. The runner shapes the result into inputs for statistical inference and persists the result to its snapshot or report. Only the query runner needs warehouse credentials. The Python engine receives data shaped for analysis.

[Base runner](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/queryRunners/QueryRunner.ts) · [Experiment runner](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/queryRunners/ExperimentResultsQueryRunner.ts) · [Report runner](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/queryRunners/ExperimentReportQueryRunner.ts) · [Integration contract](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/types/Integration.ts)

See the [backend architecture](architecture.md) for the end-to-end flow. See the [cflag query runner](../../src/workers/query-runner.md) for the corresponding job lifecycle.
