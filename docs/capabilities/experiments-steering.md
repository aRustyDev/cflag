# Experiments and traffic steering

## Experiments API

Provide an authenticated, project-scoped management surface backed by the Experiment Operator. The URLs below are design contracts.

| Action | HTTP example | Behavior |
|---|---|---|
| List and inspect | `GET /v1/projects/{project}/experiments`, `GET /v1/experiments/{id}` | Paginate a scoped inventory and report desired vs observed publication status. |
| Create and edit | `POST /v1/projects/{project}/experiments`, `PATCH /v1/experiments/{id}` | Create or change a draft. Require the expected revision on an edit and report an explicit conflict for stale writers. |
| Validate and preview | `POST /v1/experiments/{id}/validate` | Validate targeting, expected split, run identity, metric definitions, and capability. Return a compiled diff and any warnings or errors. |
| Approve or operate | `POST /v1/experiments/{id}/actions/{action}` | Submit, approve, start, ramp, pause, resume, stop, rollback, or archive. An idempotency key and expected revision protect retries and concurrency. Publish asynchronously with observed status. |
| Run and read reports | `POST /v1/experiments/{id}/analyses`, `GET /v1/jobs/{id}`, `GET /v1/experiments/{id}/results` | Resolve a run and analysis revision, enqueue work, then read the latest complete snapshot or an immutable snapshot by ID. |
| Import history | `POST /v1/experiments/imports` | Register externally assigned events and analysis metadata. Validate identifiers, declared arm mapping, intended split, and time range. |

Scope every action to the project's configured environments even when the path uses a global experiment ID. Prefer soft archive and immutable revisions for audit and replay. Give bulk operations explicit per-target results.

## Experiment configuration

An experiment is a stable tracking key, descriptive metadata, owned project, environments, a hypothesis, and a revisioned set of variants, traffic settings, and metrics. Each run or phase identifies start/end policy, chosen assignment unit, eligible audience, coverage, conditional arm weights, sticky behavior, exclusion/holdout membership, and optional publication prerequisites. Delivery settings map variant IDs to one or more Flagship flag values. The analysis plan defines goal, secondary and guardrail metrics, attribution windows, outcome maturity policy, engine/model settings, dimensions, expected allocation by phase/stratum, and DQCs.

A draft can be edited. A published revision is immutable. A material change to randomization, eligibility, or arm weights starts a tracked phase or a new run under explicit rules. Keep flag configuration and statistical design versions together in the audit journal, and include the effective policy version in emitted events.

## How experiments steer traffic

| Capability | Flagship implementation and application responsibility |
|---|---|
| **Fixed A/B/n and coverage** | Use ordered cumulative thresholds and one scalar bucketing attribute. For 10% coverage split 50/50, set 5% control and 10% treatment with an excluded default. Cover 100% of eligible traffic only when intended. The Worker distinguishes real exposure from forced variants, errors, and the excluded default. |
| **User or client filtering and saved audiences** | Compile allowlisted attributes and auditable audience expressions to Flagship conditions. If an audience depends on product-side data, resolve membership in application context. Maintain a versioned shared definition in the catalog. |
| **Prerequisites and mutual exclusion** | Evaluate an independent project/namespace gate first, then evaluate the relevant experiment flag. Compute membership from a shared deterministic namespace bucket or persist it. Flagship buckets independently per flag, so per-flag percentage filters alone can overlap. |
| **Sticky assignments** | For a fixed configuration, use stable bucketing. For membership across login changes, ramps, and revision changes, reuse a persisted or signed assignment plus identity resolution rules. Define which changes preserve or expire it. A private DO can create the initial assignment atomically when that guarantee is needed. |
| **Ramps, approvals, rollback** | The controller plans and approves versions, then publishes them through the Flagship API. Record the previous desired config, affected flag keys, and observed results. Use scheduled jobs for ramp steps and guardrail-driven actions. Capture effective policy version from the flag value or from the local policy being evaluated. |
| **Holdouts** | Compute a stable shared gate against a deliberately preserved baseline. Assign a comparison cohort and record membership. Apply the gate across all covered flags and preserve it during the measurement period. Run-time composition enforces the common gate even when multiple flag revisions propagate at different times. |
| **Interleaving** | Flagship selects enrollment and the ranker configuration. Application code obtains both ranked lists and runs team-draft interleaving or another explicitly selected algorithm. Serve the result and emit a ranking impression plus downstream engagements with item provenance. Cache/precompute candidates where appropriate without changing the live attribution contract. |
| **Contextual bandits** | The trainer learns from versioned actions and rewards. The controller can publish small sets of context predicates and cumulative weights to Flagship. For a larger or faster-moving policy, use a versioned model interpreted by the Worker. Retain the actual action probability and publish with exploration floors, evaluation intervals, and rollback state. |

Flagship's management API provides app and flag operations. Evaluation is a separate binding that returns the selected configured value and optional details. Validate the compiled output against Flagship's operators, nesting, keys, and variant-size limits. Tests should cover overlapping rules, boundary percentages, missing identifiers, excluded defaults, and evaluation under old and new revisions. [Flagship API](https://developers.cloudflare.com/api/resources/flagship/) · [Targeting](https://developers.cloudflare.com/flagship/targeting/) · [Rollouts](https://developers.cloudflare.com/flagship/targeting/percentage-rollouts/) · [Limits](https://developers.cloudflare.com/flagship/reference/limits/) · [GrowthBook experiment setup](https://docs.growthbook.io/app/experiment-configuration)

## Offline A/B and live measurement

| Mode | Supported workflow and required facts |
|---|---|
| **Never served** | Replay input to both implementations or shadow sampled eligible requests. Capture input reference, candidate/model versions, output, cost, latency, errors, and a quality label where available. Report this as a paired offline benchmark. An off-policy estimate of response needs logged historical context, actions, known selection probabilities, outcomes, and enough support for the new policy's actions. |
| **Live traffic** | For randomized A/B/n, capture valid control and treatment exposure in comparable conditions and observed outcomes at the declared grain. Interleaving compares preferences within mixed lists and needs impressions and item-level engagements. Holdouts maintain a live baseline across releases and need stable membership and comparable long-horizon outcomes. |
| **Historical experiments** | Import assignments and outcomes from a supported source, without publishing any Flagship change. Preserve identifiers, actual exposed variant, timestamps, declared intended allocations, phases, and event-schema mappings. Allow reanalysis under a new explicit analysis revision. |

Interleaving measures comparative preference on a mixed surface. A conventional A/B test measures the effect of shipping one ranking or feature experience. Record this distinction in the report type and metric definition. [External experiments](https://docs.growthbook.io/app/importing-experiments) · [Interleaving](https://docs.growthbook.io/experimentation-analysis/interleaving) · [Holdouts](https://docs.growthbook.io/app/holdouts) · [Offline policy evaluation research](https://arxiv.org/abs/1003.5956)
