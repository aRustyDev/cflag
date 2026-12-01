# Data stores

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

See [fact-store sizing](estimates.md) and the [data contracts](contracts/schemas.md) for what each store holds.
