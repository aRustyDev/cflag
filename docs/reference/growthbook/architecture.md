# GrowthBook backend architecture

This overview follows the public GrowthBook source and documentation reviewed on 2026-11-30.

## Configuration and delivery

1. The [Express API](api.md) authenticates operator or automation actions and invokes backend services for flags, experiments, SDK delivery, and reports.
2. [MongoDB](mongodb.md) stores configuration and revisions, identity and permissions, delivery metadata, and analysis state.
3. SDK connections deliver scoped flag definitions. SDKs typically evaluate locally. GrowthBook also supports remote evaluation.

## Facts and analysis

1. Product instrumentation or an event forwarder writes assignment and outcome facts to the configured warehouse, which can be GrowthBook-managed.
2. An analysis request resolves the experiment, metric definitions, and source settings. The [query runner](query-runners.md) plans the workload and uses a source integration to query the warehouse.
3. The [statistics service](statistics-engine.md) receives data shaped for analysis. The backend saves the resulting snapshot or report in the application store and serves it through the application API.

See the [cflag backend design](../../README.md) for the equivalent control and data paths on Workers.
