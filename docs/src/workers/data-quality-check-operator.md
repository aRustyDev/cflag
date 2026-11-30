# Data Quality Check Operator

Owns check definitions, parameter validation, preview and run-now behavior, alert state, and finding explanations. The catalog holds the authoritative configuration and its immutable revisions. A KV read-through copy can accelerate versioned reads. The Experiment Operator manages definitions, and the analysis job runs the check library with the same watermark as the result snapshot.

The [first slice](../../implementation-spec.md#attribution-and-output) runs SRM and crossover checks, and records maturity and launch gating for final inference. See [data quality checks and guardrails](../capabilities/analytics-statistics.md#data-quality-checks-and-guardrails) for expanded checks and how findings can feed the controller.
