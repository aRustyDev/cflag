# Statistics, diagnostics, and optimization

cflag can calculate these methods from versioned warehouse inputs. For heavier numerical kernels, Cloudflare Containers or Wasm remain native options. Plan to test agreement with published formulas and versioned GrowthBook reference fixtures. See the [matrix conventions](README.md).

## Inference and metric adjustments

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| S01 | Fixed-horizon binary A/B estimates and confidence interval | B — proportions and a score interval in the report Worker | D18 E02 | 3 | M | PoC → MVP → MVP | Admin | JOB, API | FACT mature outcome counts → REPORT rates, absolute lift and interval |
| S02 | Frequentist engine for mean, ratio and supported metrics | B — pure numerical engine over typed SQL inputs | S01 D19 D20 | 4 | L | Prototype → MVP → Production | Admin | JOB, API | Unit moments and ratio covariance → REPORT test, uncertainty and p-values |
| S03 | Bayesian engine and posterior decision outputs | B — validated effect prior, posterior and risk computations | S02 | 4 | L | Prototype → MVP → Production | Admin | JOB, API | Aggregates and prior inputs → REPORT credible interval, probability and expected loss |
| S04 | Sequential frequentist testing | B — confidence sequences with fixed tuning and snapshot history | S02 E17 | 5 | L | PoC → Prototype → Production | Admin | JOB, API | CAT sequential plan + REPORT versioned looks → confidence sequence |
| S05 | CUPED and pre-exposure regression adjustment | B — Warehouse SQL produces pre/post cross-products | S02 D05 D10 | 5 | XL | PoC → Prototype → Production | Admin | JOB, API | WH baseline covariates and outcomes → REPORT regression diagnostics |
| S06 | Post-stratification | B — combine stable strata with sparse-cell and weighting rules | S05 D15 | 5 | L | PoC → Prototype → Production | Admin | JOB, API | WH pre-treatment strata and weights → REPORT adjusted effect and variance |
| S07 | Holm–Bonferroni and Benjamini–Hochberg corrections | B — deterministic corrections over defined metric families | S02 | 3 | M | Prototype → MVP → Production | Admin | JOB, API | CAT comparison family + REPORT raw p-values → adjusted results |
| S08 | Statistical dimensional analysis and sparse/high-cardinality views | B — typed slices, bounded queries and explicit comparison families | D15 S02 S07 | 4 | L | Prototype → MVP → Production | Admin | JOB, API | WH subject dimensions → REPORT cell aggregates and tests |
| S09 | Quantile treatment-effect testing | B — exact or documented approximate order statistics plus unit-aware inference | D23 S02 D10 | 5 | XL | PoC → Prototype → Production | Admin | JOB, API | WH distribution/cluster links → REPORT quantile estimate and uncertainty |
| S10 | Cluster-randomized experiments and subunit analysis | B — aggregate within clusters and compute ratio variance at cluster grain | D20 D05 S02 | 5 | XL | PoC → Prototype → Production | Admin | APP, IN, JOB, API | FACT/WH cluster→subunit, cluster moments and integrity diagnostics |
| S17 | Scaled impact across the eligible population | B — versioned scaling denominator and scope | S02 D32 | 4 | L | Prototype → MVP → Production | Admin | JOB, API | WH eligible population estimate + REPORT effect → impact summary |
| S18 | Absolute/relative difference, baseline switching and result tooltips | B — recompute from common effect input with explicit zero handling | S02 | 3 | M | Prototype → MVP → Production | Admin | API, JOB | REPORT arm inputs, effect kind, baseline and computed outputs |
| S19 | Power estimates, MDE, traffic needs and historical calibration | B — estimate from historical unit-level variance and allocation | S02 D32 | 4 | L | Prototype → MVP → Production | Admin | JOB, API | WH traffic/variance → REPORT sample and duration projections |
| S23 | Adjusted versus unadjusted and uncapped diagnostics | B — execute paired analysis configurations and record explanations | S02 D16 | 4 | L | Prototype → MVP → Production | Admin | JOB, API | CAT capping/adjustment inputs → REPORT side-by-side analyses |
| S24 | First exposure, full-duration or windowed attribution and data maturity | B — reusable temporal joins with fixed inputs | D01 D16 E02 | 4 | L | Prototype → MVP → Production | Admin | JOB, API | FACT/WH event time and first/activation exposure → mature unit inputs |
| S25 | Custom per-metric priors and sensitivity analysis | B — version priors and compute sensitivity for a shared dataset | S03 D16 | 3 | M | Prototype → MVP → Production | Admin | JOB, API | CAT prior parameters → REPORT model version and alternative estimates |

## Health and decision diagnostics

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| S11 | Sample ratio mismatch and allocation health | B — exact equal-split check first, versioned tests for adaptive epochs later | E01 E02 D01 | 3 | M | PoC → MVP → MVP | Admin | JOB, API | Assigned distinct users per arm + CAT expected split → REPORT SRM |
| S12 | Multiple-exposure and crossover checks | B — observe competing arms at the declared identity grain | D01 E02 | 2 | S | PoC → MVP → MVP | Admin | JOB, API | FACT seen-arm sets → REPORT counts and redacted details |
| S13 | Minimum data and maturity thresholds | B — report complete denominators and pending units | S01 D18 | 2 | S | PoC → MVP → MVP | Admin | JOB, API | CAT minimums and time windows → REPORT sample/eligibility states |
| S14 | Variation-ID mismatch diagnosis | B — compare actual named arms to evaluated revision | E03 D01 | 2 | S | Prototype → MVP → Production | Admin | IN, JOB, API | FACT observed variant/policy + CAT arm mappings → REPORT mismatch |
| S15 | Suspicious uplift and configuration plausibility checks | B — metric thresholds with recorded reasons | S02 D16 | 3 | M | Prototype → MVP → Production | Admin | JOB, API | CAT plausibility rules + REPORT estimates and denominator stats |
| S16 | Goal, secondary and guardrail decision metrics | B — direction and harm tolerances evaluated against report evidence | E04 S02 S13 | 4 | L | Prototype → MVP → Production | Admin | JOB, API | CAT check version and thresholds → REPORT finding → controller candidate |

## Adaptive and ranking algorithms

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| S20 | Thompson sampling and multi-arm allocation math | B — compute a bounded reward model on Worker/Wasm or Container | S03 D31 | 5 | XL | PoC → Prototype → Production | — | JOB | WH rewards and arm moments → CAT weight proposal and exploration settings |
| S21 | Contextual tree learning, leaf weighting and epoch correction | B — numerical training on representative data. Use a Container when needed. | S20 D31 D15 | 5 | XL | PoC → Prototype → Production | — | JOB | WH context/reward history → policy tree, epochs and REPORT diagnostics |
| S22 | Paired ranking inference and user-preference tests | B — use credited items and ranking-level or user-level comparison | D30 S02 | 5 | XL | PoC → Prototype → Production | Admin | JOB, API | WH ranked impression and item credits → REPORT paired or per-user scores |

[GrowthBook statistical overview](https://docs.growthbook.io/statistics/overview) · [Aggregate data](https://docs.growthbook.io/statistics/aggregation) · [Sequential](https://docs.growthbook.io/statistics/sequential) · [CUPED](https://docs.growthbook.io/statistics/cuped) · [Multiple comparisons](https://docs.growthbook.io/statistics/multiple-corrections) · [Quantiles](https://docs.growthbook.io/statistics/quantile) · [Clusters](https://docs.growthbook.io/experimentation-analysis/cluster-experiments) · [Contextual bandit methodology](https://docs.growthbook.io/statistics/contextual-bandit-technical) · [Workers Wasm](https://developers.cloudflare.com/workers/runtime-apis/webassembly/)
