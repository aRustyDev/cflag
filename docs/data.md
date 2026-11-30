# Data stores, growth, and schemas

## Application store

GrowthBook's MongoDB-equivalent state is the control system's durable catalog. cflag needs project/environment configuration, an experiment inventory, versioned delivery intentions, authorization references, and versioned report metadata. It can rely on an external identity provider for credential lifecycle. It can delegate flag definitions and live evaluation to Flagship while keeping each experiment's desired configuration and publication history.

| Option | Good fit | Design tradeoff |
|---|---|---|
| **SQLite Durable Object per project/environment** | D1-free catalog, conditional updates, serialized publication intents, transactional audit, and job leases within one scope | Project-wide filters are easy within one object. Cross-project inventory needs a separate compact directory or shared store. Concentrated request volume and large queries contend within a scope. |
| **D1** | Conventional application metadata such as projects, memberships, lists, reports, and joins across experiment records | Easy SQL binding and a shared relational view. Shares SQLite's single-database size envelope. Use a DO for coordination if needed. A viable future choice if a shared metadata catalog matters more than the D1-free preference. |
| **Workers KV** | Immutable versioned config and cached report summaries read at the edge | Propagation is eventual. Keep draft writes, approvals, assignment creation, leases, and the latest authoritative version in the catalog. A stale cache can serve a previously published read model where acceptable. |
| **Postgres or MySQL through Hyperdrive** | Existing external DB, globally queryable metadata, relational constraints, and reusable history | Hyperdrive pools connections to the database. The external database stores the data and has its own availability and cost. Use independent roles for metadata writers and analysis readers. |
| **R2** | Large immutable artifacts, archived event exports, and full report payloads | Address artifacts by key. Use a catalog and SQL engine for arbitrary predicates and joins. |
| **Analytics Engine** | Flag use, route latency, fallback/error trends, and capture health | Adaptive sampling makes it appropriate for operational trends. Keep experiment exposures, assignment history, and exact outcome records on the durable fact path. |

For v1, use a catalog DO per project/environment, one experiment fact DO per run, and an optional cache. Begin with a stable list of project scopes from the authenticated user's configuration. Move the catalog to a shared relational service when cross-project search, transacting changes across projects, or centralized identity queries need to become first-class features. [DO storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [KV consistency](https://developers.cloudflare.com/kv/concepts/how-kv-works/) · [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) · [Analytics Engine sampling](https://developers.cloudflare.com/analytics/analytics-engine/sampling/)

## Does cflag need a warehouse?

**Yes as a data responsibility. Usually no as a separate v1 deployment.** The experiment DO is a small fact store with SQL and can play the warehouse role for a run. It supports local joins of exposures, outcomes, and materialized baseline data. A single global “warehouse DO” would put all reads and writes behind one object and its 10 GB cap. Each DO database has its own private storage.

Add a shared query adapter when one of these requirements becomes routine:

- Join across experiments, regions, or shards or deduplicate subjects across a long-lived holdout.
- Look back over product outcomes from **before** a run existed and reuse that history for multiple experiments, CUPED, historical cohorts, or power analysis. A run can use a baseline snapshot with cutoffs if one already exists at enrollment.
- Reprocess late or restated facts, reattribute historical outcomes, or scan full event distributions or high-cardinality dimensions frequently.
- Support arbitrary SQL across projects, retain more history than an object can hold, or keep report scans from slowing capture.

For shared SQL, prefer **Postgres through Hyperdrive** if there is an existing database and work is join-heavy, frequently updated, or needs GrowthBook's native Postgres adapter. For growing append-heavy history and occasional large scans, use **R2 Iceberg with Basin Pipelines and Basin SQL** if its tested SQL support fits the intended analysis. R2-only exports can remain an archive until queries require an engine. [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) · [GrowthBook sources](https://docs.growthbook.io/app/datasources) · [Basin overview](https://developers.cloudflare.com/basin/) · [Basin SQL limitations](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/)

## Estimate fact-store growth

Use actual SQLite growth per retained record after indexes and storage overhead. A sizing model is:

`physical bytes ≈ events/day × retention days × observed bytes/event + hot rollups + baseline/identity state + working headroom`

The table assumes **250 bytes per stored event**, including illustrative row and index overhead, and **30 days of retained data**. The estimate covers retained exposures and outcomes and uses an assumed physical row width. Interleaving impressions or context-heavy records can be much larger.

| Events per day for one run | 30-day footprint | Days to 10 GB at that rate, before headroom |
|---:|---:|---:|
| 100,000 | 0.75 GB | 400 |
| 1,000,000 | 7.5 GB | 40 |
| 5,000,000 | 37.5 GB | 8 |
| 10,000,000 | 75 GB | 4 |

For one million events/day, a 6 GB planning target would be about 24 days at this assumed row width. If the measured row grows to 500 bytes, the same target falls to about 12 days. Measure `sql.databaseSize` using representative events and indexes, after initial load and after retention has cycled. Measure sustained batch throughput, concurrent ingestion and report latency, and rows scanned/written. A secondary index adds write work, and deleting expired rows also incurs writes. [SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) · [DO pricing and row accounting](https://developers.cloudflare.com/durable-objects/platform/pricing/)

If one run needs multiple objects, keep a stable shard mapping per run and route by the analysis unit, or by cluster for a cluster experiment. Keep a unit's exposures and outcomes together before creating additive summaries. Merge sums and cross-products only after each unit is resolved. A shared store supports full-distribution scans and joins that span those shards. For archived facts, page by durable ingest sequence or another unique cursor, write deterministic batches, track a committed export watermark per shard, and retain local data until the destination confirms the batch. Replay duplicates by event ID and represent corrections explicitly.

## Logical schemas and ownership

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
