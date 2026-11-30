# Analytics and statistics

## Analytics reads SQL

An analytics read answers a specified question about captured facts. It can inspect exposure records and counts, build numerator and denominator metrics, or prepare a distribution. Statistical inference takes those results and estimates uncertainty or issues a decision signal.

Start with the `ExperimentAnalysis` workload in one private Worker. Use typed plans such as `getExposureHealth`, `getMetricAggregates`, `getDimensionSlice`, and `getMetricDistribution` with explicit experiment/run scope, definition revisions, and bounded time ranges. Parameter-bind values and select SQL templates from versioned metric definitions. Public report readers receive scoped snapshots, summary rows, or paginated diagnostics. Internal analysts can use an explicitly configured source adapter and separately scoped SQL access for ad hoc work.

| Seam | cflag contract |
|---|---|
| **Request** | Kind, tenant scope, run/phase, metric definition versions, requested time bounds or watermark, analysis settings, adapter capability requirements, actor. |
| **Plan** | An attribution rule, expected allocation, unit and dimension grain, required sources, bounded query operations, cost/row budget, and intermediate schema. Start with a single canonical plan per analysis type. |
| **Execute** | A run-local SQLite adapter and, when needed, a shared store adapter. Stream or page results with a stable ordered cursor. Report source limitations, progress, scan counts, and cancellation if available. Bind query values. |
| **Prepare** | Resolve eligibility and dedupe, determine first exposure, retain crossover evidence, join outcomes in the configured attribution window, build one metric row per appropriate unit, then aggregate by arm and slice. Document how zeros, missing data, late outcomes, and ratios contribute. |
| **Infer** | Accept versioned statistic inputs, independent of SQL dialect and credentials. Return effect estimates, intervals, probabilities or p-values, quality indicators, and diagnostics. |
| **Persist** | Publish immutable snapshots with input watermark, data/source versions, metric/revision versions, and engine build. Use a complete snapshot as the read model. |

A watermark records what facts were visible to the run, with a cursor per shard if present. When new outcomes arrive late or a prior fact is restated, allow a rebuild of the affected interval. Distinguish closed outcomes from data that has yet to mature relative to a conversion window. Retain enough context to repeat an analysis under the same specification and data cutoff. [GrowthBook warehouse query runner](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/queryRunners/ExperimentResultsQueryRunner.ts) · [Aggregate input format](https://docs.growthbook.io/statistics/aggregation) · [DO SQLite storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)

## Jobs and statistical engines

Both Cron and on-demand refresh submit the same analysis job. A scheduled entry point discovers due work. An explicit request creates or returns a job record and can request a fuller rebuild. The execution Worker takes a durable lease, resolves a watermark, plans queries, generates aggregates, runs inference and checks, and commits a result snapshot. Scheduled health, attribution snapshots, backfills, bandit training, safe rollout, and export can use additional job kinds. Begin with an experiment refresh and diagnostics. Split work into independent pages or Workflow steps when it exceeds one invocation's CPU or memory budget. See [job lifecycle and failure handling](../workers/query-runner.md#scheduled-and-on-demand-jobs).

Use **one inference interface with multiple engine choices**. Fixed-horizon frequentist analysis is a useful initial engine. Bayesian inference and sequential frequentist inference can use the same reporting API with model-specific settings and output fields. Bandit training is a distinct job contract because it returns a proposed delivery policy as well as diagnostics. Persist method, algorithm version, baseline, priors, thresholds, and tuning where applicable. Keep the initial numerical path in TypeScript if a tested library or straightforward implementation covers it. Compare estimates with versioned GrowthBook/native Python reference fixtures before claiming parity.

### Would Wasm fit?

**Yes for selected numerical kernels.** Good candidates for bounded typed-array inputs include distribution CDFs and quantiles, special functions, stable moment merging, deterministic resampling, and small optimization or linear algebra workloads. SQL still handles joins and grouping. TypeScript handles job orchestration. Compile a focused Wasm module ahead of time, define a narrow typed interface, and pass aggregates or bounded input batches. Use consistent random seeds where reproducibility matters.

GrowthBook's existing deployment starts native Python child processes or calls a remote HTTP statistics service. Its Python package uses compiled scientific dependencies, so running the package on Python Workers through Pyodide would need a separate compatibility and footprint benchmark. For early parity with broad GrowthBook methods, a CPython Container or external stats service is the closest deployment model. For an edge-native design, start with a small engine and add Wasm only where benchmark results justify the runtime and build complexity. [Python process adapter](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/services/python.ts) · [Package dependencies](https://github.com/growthbook/growthbook/blob/main/packages/stats/pyproject.toml) · [Workers Wasm](https://developers.cloudflare.com/workers/runtime-apis/webassembly/) · [Python Workers packages](https://developers.cloudflare.com/workers/languages/python/packages/) · [Containers](https://developers.cloudflare.com/containers/)

Benchmark peak memory including JavaScript and Wasm buffers, serialization overhead, cold and warm invocation time, and deployed CPU. Workers apply a 128 MB isolate memory limit including Wasm allocations. A Worker budget also applies to long computations. Run under typical and worst supported workloads, and compare numerical error on rare outcomes, empty cells, near-zero denominators, large counts, and tied quantiles. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

## Statistical capability and data requirements

DO SQLite can produce the tabular inputs for all the following methods. A reporting Worker or a stats service completes numerical inference. Rows discarded before aggregation cannot be recovered from arm averages.

| Capability | Necessary inputs and computation |
|---|---|
| **Bayesian priors, posteriors, and inference** | Keep counts and moments, metric type, effect scale, versioned prior, and analysis model. GrowthBook describes a normal effect prior and combines it with a lift estimate and uncertainty. Run posterior intervals, risk or expected loss, and probability calculations in the engine. [Statistical details](https://docs.growthbook.io/statistics/details#bayesian-engine) |
| **Frequentist inference and sequential testing** | Build signed absolute or relative effect and standard errors from the correct per-unit denominator. Persist fixed-horizon or confidence-sequence mode, significance level, and fixed tuning parameter as appropriate. A refreshed snapshot must retain the original design. [Frequentist methodology](https://docs.growthbook.io/statistics/details) · [Sequential testing](https://docs.growthbook.io/statistics/sequential) |
| **CUPED and post-stratification** | Join pre-treatment covariates by the randomization unit and the correct historical cutoff. Keep counts, means, squares, and pre/post cross-products, plus immutable strata or membership definitions and stratum weighting. Record missing baseline treatment and sparse cells explicitly. [CUPED and post-stratification](https://docs.growthbook.io/statistics/cuped) |
| **Dimensions and multiple testing** | Define dimensions from pre-treatment facts when they are used for causal subgroup comparisons. Preserve numerator and denominator within each cell. Define the comparison family and optionally use Holm–Bonferroni or Benjamini–Hochberg across its raw p-values. Include sparse-cell thresholds. [Multiple testing corrections](https://docs.growthbook.io/statistics/multiple-corrections) |
| **Quantile testing** | Collect raw metric observations or unit totals for the intended estimand, and retain the unit relationship for repeated observations. SQL can get order statistics, while the inference engine handles uncertainty and clustering. Use approximate sketches only where the metric and uncertainty method support them. Exact reanalysis needs the underlying distribution data. [Quantile testing](https://docs.growthbook.io/statistics/quantile) |
| **Cluster experiments** | Persist cluster and subunit IDs, assign by cluster, and group subunit outcomes by their randomized cluster. Compute uncertainty and SRM using cluster counts. For subunit-level ratios, preserve the per-cluster numerator and denominator moments and covariance input. [Cluster experiment methodology](https://docs.growthbook.io/experimentation-analysis/cluster-experiments#methodology) |
| **Contextual bandits and sticky bucketing** | For training retain policy version, context/leaf, chosen arm, probability, and reward. Resolve delayed outcomes with explicit cutoffs, enforce exploration floors, and publish immutable weights with diagnostics through the controller. Sticky assignment state belongs to the delivery contract and uses a stable record keyed by run and unit. [Bandit technical details](https://docs.growthbook.io/statistics/contextual-bandit-technical) · [Sticky bucketing](https://docs.growthbook.io/app/sticky-bucketing) |

For most fixed metrics, sharded analyses can merge counts, sums, squares, and cross-products after attribution and per-unit aggregation. Ratio and regression adjustment need the relevant cross-products. Quantile inference, repeated event distributions, and arbitrary joins benefit from shared storage. Using a shared store also gives cflag a path to publish assignment and outcome views for GrowthBook's analysis-only mode. [GrowthBook assignment data](https://docs.growthbook.io/app/datasources) · [GrowthBook external experiments](https://docs.growthbook.io/app/importing-experiments)

## Data quality checks and guardrails

| Check | Required input and behavior |
|---|---|
| **Sample Ratio Mismatch** | Compare distinct eligible randomization units per arm to intended weights, using the actual phase or policy. Compute the goodness-of-fit result with the appropriate method. Stratify or account for time-varying assignment when needed. |
| **Multiple exposures** | Detect units seen in more than one variant and report the affected counts and rates. Transport duplicates and true crossovers have distinct definitions. |
| **Guardrail metrics** | Evaluate a versioned metric with direction, harm tolerance, uncertainty method, and minimum data. Store the diagnostic prior to any controller action. |
| **Minimum data** | Count units, conversions, observations, or clusters as the design requires. Record the sample size used in each arm and any maturity threshold. |
| **Variation ID mismatch** | Compare observed IDs with the declared arm mapping for the evaluated phase/revision. Attribute fallbacks and unknown values through explicit reason categories. |
| **Suspicious uplift** | Compare lift or an input metric to a configured plausibility range and surface an investigation signal. Keep contributing counts and conditions. |

DQC definitions are versioned application records. The check library reads the chosen revision, computes findings with the same input watermark as the snapshot, and writes structured results that the API can explain. A controller can turn specific validated guardrail findings into a pause or rollback according to the experiment's declared policy. [GrowthBook data quality checks](https://docs.growthbook.io/statistics/overview#data-quality-checks)
