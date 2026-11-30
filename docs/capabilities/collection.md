# Collection and the Workers SDK

## SDK equivalent

The application Worker uses the native Flagship binding through a small first-party TypeScript wrapper. A team that already uses OpenFeature can adapt its provider to the same event contract. The wrapper resolves a consistent assignment identity and evaluation context, calls a typed `get*Details()` method, and returns the evaluated value and metadata to the application. The application invokes an exposure hook at the common point where control or treatment is used. A successful outcome has its own explicit hook at a server action, browser beacon, or upstream event producer. This matches the separation between GrowthBook's evaluation callback and its outcome tracking. [Flagship binding methods](https://developers.cloudflare.com/flagship/binding/methods/) · [GrowthBook tracking](https://docs.growthbook.io/features/feature-flag-experiments)

Suggested boundaries are `evaluate(flag, context)`, `recordExposure(decision, event)`, and `recordOutcome(event)`. An exposure handle carries scope, run/phase, actual policy version, variant, event time, and pseudonymous unit key. If a browser returns a handle for attribution, verify its integrity and scope at ingestion. Server-generated facts remain the preferred source for server-side conversion events. SDK interactions can use a batch RPC over a service binding to a typed collector or DO, with an authenticated HTTPS compatibility route for external applications.

## What to capture and why

| Event or field | Capture point and purpose |
|---|---|
| **Flag evaluation** | Count checks, default/fallback reasons, errors and resolved variants. Use request-scoped memoization for repeated evaluation of the same input. These are operational signals for adoption and performance. |
| **Eligible exposure** | At a common entry point where either experience takes effect. Record event ID, project/environment, run/phase, flag and actual variant, policy revision, UTC time, assignment-unit type and pseudonymous key. These are the denominator, join key, and evidence of delivery. Separate excluded users, SDK defaults, forced QA, and evaluation errors from valid randomized exposures. |
| **Outcome** | At the observed business or guardrail event. Record event ID, timestamp, unit/linked identity, metric name, value or numerator/denominator, and relevant event properties. Windowed joins attribute outcomes to exposures. Retain event time and ingest time so out-of-order arrivals can be rebuilt. |
| **Pre-exposure baseline** | Capture independently of the experiment or materialize it with a cutoff before exposure. A stable unit ID, covariate, timestamp/window, and definition version support CUPED and power analysis. |
| **Dimensions and clusters** | Allowlisted pre-treatment dimensions make stratification and diagnostics repeatable. Persist cluster and subunit IDs when assignment and measurement units differ. Capture identity mappings only where needed and scope them to a project. |
| **Adaptive policy** | Record selected arm, policy revision, leaf/context, and actual assignment probability, plus reward definition and attribution time. The trainer needs actions and outcomes, with coverage and delays visible. |
| **Interleaving** | Record a stable ranking/impression ID and an ordered item list with item ID and ranker credit. Each measured engagement carries the item ID and, for paired analysis, the impression ID. This allows attribution to the list that actually appeared. |
| **Holdout** | Record holdout ID/revision, assigned cohort, and exposure/enrollment time under the common gate. Keep same-definition outcomes for the withheld and comparison cohorts to measure cumulative release effects. |

Collect flag-evaluation volume, normalized route, status class, and sampled operational latency in Workers Observability or Analytics Engine where estimates are sufficient. An exact guardrail requires durable unit-level facts at the design's measurement grain. Declare sampling, inclusion, and retention policies in the metric or event schema. [Workers Observability](https://developers.cloudflare.com/workers/observability/) · [Analytics Engine sampling](https://developers.cloudflare.com/analytics/analytics-engine/sampling/) · [Interleaving exposures](https://docs.growthbook.io/experimentation-analysis/interleaving/setup#step-2-track-exposures)

## Acceptance and routing

- Route fact records by project/environment and run. For late outcomes, resolve a verified exposure handle, explicit applicable run IDs, or export general outcome facts to the shared store for later attribution. Preserve source event IDs when one outcome applies to several runs.
- Deduplicate retries by producer and event ID. Preserve genuine additional exposures so crossover checks remain possible. Resolve the earliest eligible exposure using event time and a deterministic tie-break, while tracking other variant IDs.
- An event is durably accepted once its DO write is confirmed, or once the queue acknowledges it if buffering is enabled. Use best-effort capture for operational signals that can tolerate loss. Surface ingestion errors and duplicates by producer and revision so analysis quality is visible.
- Accept stable pseudonymous identifiers and allowlisted dimensions. Keep message sizes and batches bounded. Use separate backfills with provenance and validate schema/version at ingestion.
- Local development uses the local Flagship store and SQLite DO. Feed the same event contract through a local sink to test dashboards that use Analytics Engine in production.

[Flagship local development](https://developers.cloudflare.com/flagship/configuration/#local-development) · [Workers binding behavior in local development](https://developers.cloudflare.com/workers/local-development/bindings-per-env/) · [The ctx execution context](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)
