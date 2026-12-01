# Logical schemas and ownership

Identifiers are opaque strings unless stated otherwise. Store time in UTC and use a typed epoch-millisecond representation in the Worker contract. Include project/environment scope in storage and authorization keys even where a DO name already scopes a record. Keep stable variant IDs independent of display labels.

| Contract or logical table | Key fields and constraints |
|---|---|
| `project_environment` | Project and environment IDs, Flagship app ID, authorization and credential **references**, identity policy, feature policy, retention, source adapter and schema version. |
| `experiment`, `experiment_revision` | Stable experiment ID and tracking key, immutable revision, draft and lifecycle state, variants, scopes and filters, coverage and per-arm weights, assignment unit, attribution plan, primary and guardrail metric IDs, linked flags, ownership, and approval settings. |
| `run`, `phase`, `policy_revision` | Run and phase IDs, active time range, assignment method, intended allocation by stratum, seed/version, holdout/namespace association, effective revision, policy/rule digest, configured grace or migration semantics. |
| `publish_intent`, `audit_event` | Idempotency key, actor and scope, expected prior revision, target identifiers, desired/observed digest, per-target status, error metadata, timestamps. |
| `metric_revision`, `dqc_definition` | Stable ID and immutable version, event selector, unit, numerator and denominator, inclusion/capping, windows, direction, thresholds, parameter schema, rule and data-source capabilities. |
| `exposure_event` | Event ID, scope, run/phase/revision/flag and variant IDs, assignment-unit type and key, event and ingest times, identity resolution, optional cluster/subunit, dimensions, context or policy metadata. Unique producer/event ID. Keep crossover evidence. |
| `first_exposure` | Derived earliest eligible exposure per run and unit, with deterministic tie-breaking. Track any other seen variants separately for DQCs. Watermark supports rebuilding after late arrivals. |
| `outcome_event` | Event ID, producer, pseudonymous unit or linked identity, event and ingest timestamps, metric/event type, value or numerator/denominator, optional dimensions, item/ranking IDs and run routing context. |
| `baseline_fact`, `identity_link` | Unit and metric/dimension, effective window or event time, source version, cutoff used at analysis. Identity links contain pseudonymous IDs, validity interval, and mapping provenance. |
| `ranking_impression`, `policy_reward`, `sticky_assignment` | Impression ID with displayed positions and ranker credit. Rewards reference action and policy version. A sticky assignment is unique on run and assignment-unit key and holds initial variant, version, and optional expiry. |
| `job`, `analysis_snapshot`, `check_result` | Scoped job ID, kind, idempotency key, attempts/lease, input watermark/version and digest. A snapshot ties results to engine/version, revision, and data watermark. DQCs reference snapshot and rule version and keep severity and supporting counts. |
| `export_checkpoint` | Destination, schema and run/shard IDs, confirmed cursor, batch digest, and last timestamp. |

Store reason and fallback details when they explain assignment validity, and prefer allowlisted pre-treatment dimensions over full request contexts. Retain raw experiment facts while they are needed to answer approved metrics, diagnose delivery, and rebuild reports. Redact event/query errors before exposing them on public APIs. Expose cache and snapshots by scope, run, metric/policy revision, input watermark, and engine version. Authenticate before looking up a cached, potentially sensitive report.

See [data flows](flows.md) for the write and read paths, and the [implementation spec](../../../implementation-spec.md#fact-storage-and-collection) for the concrete v1 wire and SQLite contracts.
