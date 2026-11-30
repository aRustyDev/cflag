# GrowthBook backend reference

Upstream components were inspected in the public GrowthBook source and documentation. The counts below describe the repository directories reviewed on 2026-11-30. Cloud deployment topology and private services are outside the scope of the count.

## Express API surfaces

| Surface | Role in GrowthBook | cflag equivalent |
|---|---|---|
| Logged-in application API | Session-authenticated actions for configuration, permissions, warehouse previews, experiment state transitions, snapshots, reports, and inspection of exposure data | Default Worker HTTPS fetch entry point on an authenticated admin hostname |
| Public management API | Versioned API routes for automation with API credentials and scoped actions | Versioned HTTPS API. External callers authenticate with scoped credentials. First-party admin and automation methods call the same authorization-aware operator. |
| SDK delivery and evaluation | SDK connection keys identify scoped flag payloads. SDKs typically download definitions and evaluate locally. Remote evaluation is an optional delivery mode. | Native Flagship binding and a wrapper inside the application Worker. External SDK integration, where needed, uses the appropriate Flagship provider or an explicitly published HTTP endpoint. |
| Internal modules | Express controllers call model and service functions in the backend. They generate SDK payloads, launch analyses, and invoke the stats engine. | Named WorkerEntrypoint RPC contracts for callers in other Workers. Keep calls within one deployed Worker as ordinary module calls when authority and load are similar. |

GrowthBook's app routes include start/stop and configuration actions, snapshots and refresh, warehouse query controls, exposure diagnostics, metrics, and reports. Those routes orchestrate work and resolve permissions. The Python process and the warehouse receive specific analysis inputs from the backend. [Express route source](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/app.ts) · [GrowthBook API](https://docs.growthbook.io/api) · [Remote evaluation](https://docs.growthbook.io/self-host/remote-evaluation)

## What MongoDB holds

It is GrowthBook's application database. A user can manipulate much of its content through the UI or API, and the backend also writes records used for authentication, orchestration, and delivery.

| Category | Representative contents and relationships |
|---|---|
| **Organizations, identity, access** | Organizations and their settings, users and memberships, project visibility and roles, credentials and API-key records, SSO connections, OAuth clients/grants/codes/refresh tokens, and audit records. Projects and environments scope configuration and access. |
| **Flag delivery** | Feature definitions and defaults, environment-specific rules, draft and published revisions, linked experiment references, prerequisites, saved audiences/groups, reusable constants, SDK connections, cached SDK payloads or their metadata, webhooks and their delivery logs, code-reference metadata. |
| **Experiment design and release** | Tracking key, metadata, hypothesis, owner and tags, project/environment, status and phases, variants and weights, audience and hashing settings, linked flags, settings and goals, templates/checklists, ramp schedules, safe-rollout state, holdouts and adaptive/interleaving configuration. Which records exist depends on the feature set in use. |
| **Data and metric definitions** | Data-source identity, configuration and encrypted connection parameters, warehouse dialect/settings, assignment queries, identifier types and mapping queries, fact table definitions, metrics and metric groups, dimensions and segments, saved queries, and pipeline settings. These are definitions and references to datasets. |
| **Analysis execution** | Experiment snapshots and settings, snapshot analysis chunks, warehouse query texts, status and external query ID, cached query outputs as applicable, result summaries and errors, metric trends/time series, population estimates, ad hoc reports, and refresh schedules. Snapshots can have separate result chunks for larger analyses. |
| **Operational and collaboration records** | Audit/effect logs, webhook configurations and delivery history, comments/discussions, dashboards, reports, notifications, and event-forwarder configuration. |

The warehouse stores experiment exposure and product outcome facts. Its records can come from external instrumentation, a GrowthBook Cloud managed warehouse, or an event forwarder. A MongoDB snapshot can contain query output or cached statistics without being the warehouse of record. GrowthBook's self-host documentation also describes FerretDB as a MongoDB-compatible alternative. [Self-hosting](https://docs.growthbook.io/self-host) · [Model directory](https://github.com/growthbook/growthbook/tree/main/packages/back-end/src/models) · [Data-source model](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/models/DataSourceModel.ts) · [Snapshot model](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/models/ExperimentSnapshotModel.ts) · [Cloud ingestion and data-source options](https://www.growthbook.io/product-updates/data-onboarding-redesign)

## Query Runner seams and count

**12 concrete runner files plus one abstract base** are visible in the reviewed `packages/back-end/src/queryRunners` listing. These are workload types. A single run may submit a graph of several SQL statements. In the reviewed `integrations` directory, **14 named source integration files plus the common SQL base** represent a separate seam. Aliases and dialect helpers are outside that count. [Runner directory](https://github.com/growthbook/growthbook/tree/main/packages/back-end/src/queryRunners) · [Integration directory](https://github.com/growthbook/growthbook/tree/main/packages/back-end/src/integrations)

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

## Python statistics engine

There is **one Python package/service boundary, with at least two main inference engines**. Bayesian and frequentist inference share parts of the metric inputs and effect estimates, then calculate different outputs. Quantiles, regression adjustment, cluster methods, power calculations, and bandit policy calculations introduce additional algorithms. They run behind the same package and service boundary.

The Express backend invokes the local pool of child Python processes over a line-oriented protocol, or calls an external `/stats` endpoint when configured. The reviewed local pool defaults to a maximum of four processes. That is a concurrency setting. The `gbstats` package manifest includes NumPy, SciPy, pandas, Pydantic, and notebook-format support. For cflag this suggests a small stable request/result boundary, with freedom to use TypeScript, Wasm, or native Python behind it. [Statistics service](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/services/stats.ts) · [Python process adapter](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/services/python.ts) · [gbstats manifest](https://github.com/growthbook/growthbook/blob/main/packages/stats/pyproject.toml) · [Model details](https://docs.growthbook.io/statistics/details)
