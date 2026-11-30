# Warehouse, tracking, and external integrations

A Cloudflare Worker can implement connector logic. Each hybrid row still requires its named endpoint, account, permission, runtime or transport for equivalent behavior. Data-transfer paths must preserve source identity, query or ingestion state, and documented feature support. See the [matrix conventions](README.md).

## Warehouse and analysis connectors

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| I17 | PostgreSQL source | H — Hyperdrive connects to a customer database | D07 | 3 | M | Prototype → MVP → Production | Admin | INT, JOB, API | SEC credentials → Hyperdrive → external PG and adapter query metadata |
| I18 | MySQL and MariaDB sources | H — customer database, verify driver and dialect behavior per engine | D07 | 3 | M | Prototype → MVP → Production | Admin | INT, JOB, API | SEC credentials → compatible connector → external SQL rows |
| I19 | Microsoft SQL Server source | H — external TDS connector or Container adapter | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | SEC credentials → TDS request/cancel → normalized aggregates |
| I20 | BigQuery source | H — Google project, dataset, and service identity | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | Google job API, billing/slot metrics, schema and temporary queries |
| I21 | Snowflake source | H — customer Snowflake role, account and warehouse | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | External queries, schema, job IDs and materialization targets |
| I22 | Databricks source | H — Databricks warehouse and access/OAuth policies | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | External SQL statement execution, service principal and table schema |
| I23 | ClickHouse source | H — external ClickHouse endpoint when exact dialect/backend is required | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | ClickHouse dialect/query transport and typed results |
| I24 | Athena source | H — AWS account, workgroup, catalog and results permissions | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | Athena query job → S3 result references and adapter state |
| I25 | Redshift source | H — customer AWS cluster and dialect-specific SQL | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | SEC identity → Redshift query/plan/output metadata |
| I26 | Presto and Trino sources | H — customer coordinators and catalog authentication | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | HTTP cursor/query state → normalized rows |
| I27 | Vertica source | H — external Vertica endpoint and tested dialect/driver | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | External SQL contract, capabilities and result metadata |
| I28 | Adobe Experience Platform Query Service source | H — Adobe tenant, credentials and asynchronous query lifecycle | D07 | 5 | L | PoC → Prototype → Production | Admin | INT, JOB, API | External policy → Adobe query state and normalized result rows |
| I30 | Google Analytics data-source connector | H — Google properties and valid OAuth/API access | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | External analytics queries → adapter aggregate response |
| I31 | Mixpanel data-source connector | H — externally owned project and supported query APIs | D07 | 4 | L | Prototype → MVP → Production | Admin | INT, JOB, API | Mixpanel query spec and external result mapping |

## Vendor and distribution integrations

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| I29 | GitHub integration and CI code references | H — source access, GitHub app/admin grant or customer CI | P05 P06 | 4 | L | Prototype → MVP → Production | Admin | API, INT | Repository credentials and versioned reference scans → CAT |
| I37 | SDK webhooks, revision delivery and webhook secrets | B — signed delivery via Worker and durable outbox | F08 I02 P05 | 4 | L | Prototype → MVP → Production | Admin | API, INT | CAT SDK revision → outbox → endpoint, SEC signing and retries |
| I38 | Event webhooks and generic external notifications | B — signed HTTP events with scoped subscriptions | P07 P06 | 3 | M | Prototype → MVP → Production | Admin | API, INT | CAT event outbox, subscription filters, retry and delivery records |
| I39 | Slack app and notifications | H — Slack app approval, OAuth and workspace delivery | I38 P05 | 4 | L | Prototype → MVP → Production | Admin | API, INT | CAT notification rules and SEC Slack tokens → messages/action callbacks |
| I40 | Discord integration | H — Discord webhook or app setup | I38 | 2 | M | Prototype → MVP → Production | Admin | API, INT | CAT notification mapping → external Discord endpoint |
| I41 | Datadog dashboards/alerts and ramp rollback bridge | H — customer Datadog rules/signals and supported webhook contract | I38 F12 P05 | 4 | L | Prototype → MVP → Production | Admin | API, INT, JOB | Datadog alert → authenticated rollout action → CAT audit and FS |
| I42 | dbt semantic layer metric synchronization | H — needs dbt semantic manifests/APIs and credentials | D16 D07 | 4 | L | Prototype → MVP → Production | Admin | API, INT, JOB | External semantic artifacts → mapped CAT fact metrics and sync versions |
| I43 | Vercel marketplace, Edge Config and Flags SDK integration | H — requires Vercel program approval, APIs and runtime | I04 I08 P05 | 5 | XL | PoC → Prototype → Production | Admin | API, INT, EVAL | CAT SDK connection → Vercel Edge Config updates and provider metadata |
| I44 | Tracker mapping framework and custom event source templates | B — typed mappings with shape/identity verification | D03 D05 D11 | 4 | L | Prototype → MVP → Production | Admin | IN, INT, API | Source event mapping → normalized subject, exposure and fact rows |
| I45 | Langfuse LLM trace connection | H — external Langfuse trace source and stable trace identifiers | I44 D07 | 4 | M | Prototype → MVP → Production | Admin | INT, JOB, API | External traces and scores → WH metric facts linked to experiments |
| I46 | Arize Phoenix LLM trace connection | H — external Phoenix deployment and trace export | I44 D07 | 4 | M | Prototype → MVP → Production | Admin | INT, JOB, API | External spans, evaluation labels and trace IDs → WH metric facts |

## Named tracker mappings

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| I50 | Amplitude event mapping | H — source SDK or warehouse export from Amplitude | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | Amplitude event schema → normalized WH exposure and identity |
| I51 | CleverTap event mapping | H — external CleverTap event data and routing | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | CleverTap profile and events → normalized WH facts |
| I52 | Firebase event mapping | H — Firebase project and export or SDK events | I44 | 3 | M | Prototype → MVP → Production | Admin | IN, INT | Firebase app events and pseudo IDs → WH |
| I53 | Freshpaint event mapping | H — external Freshpaint collection and destination | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | Freshpaint event envelope → WH |
| I54 | FullStory event mapping | H — FullStory export or event hooks | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | FullStory session/event references → WH |
| I55 | Google Analytics 4 warehouse event mapping | H — GA4 event schema and external export | I44 I20 | 3 | M | Prototype → MVP → Production | Admin | IN, INT, JOB | GA4 nested event parameters → assignment and outcome facts |
| I56 | Heap event mapping | H — external Heap event capture and warehouse data | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | Heap events and identity properties → WH |
| I57 | Jitsu event mapping | H — customer Jitsu deployment or managed service | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | Jitsu event maps → WH |
| I58 | Keen IO event mapping | H — external Keen project and source schema | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | Keen event collection → WH |
| I59 | Matomo event mapping | H — external Matomo deployment or export | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | Matomo visit/event keys → WH subjects and outcomes |
| I60 | Mixpanel event mapping | H — external Mixpanel tracker/export, distinct from querying the source API | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | Mixpanel distinct ID and events → WH |
| I61 | mParticle event mapping | H — external collection or warehouse feed | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | mParticle user and event fields → WH |
| I62 | RudderStack event mapping | H — external collection/router and destination | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | RudderStack track/identify envelopes → WH |
| I63 | Segment event mapping | H — external Segment workspace and delivery policies | I44 | 2 | S | Prototype → MVP → Production | Admin | IN, INT | Segment track/identify envelopes → WH |
| I64 | Snowplow event mapping | H — external Snowplow pipeline or exported schemas | I44 | 3 | M | Prototype → MVP → Production | Admin | IN, INT | Snowplow event/schema ids and identity → WH |

[GrowthBook data source and tracker docs](https://docs.growthbook.io/app/datasources) · [Source adapters](https://github.com/growthbook/growthbook/tree/main/packages/back-end/src/integrations) · [GrowthBook integration catalog](https://www.growthbook.io/platform/integrations) · [dbt sync](https://www.growthbook.io/product-updates/dbt-semantic-layer-sync) · [LLM traces](https://www.growthbook.io/product-updates/llm-traces-experiment-metrics) · [Datadog rollback](https://www.growthbook.io/product-updates/datadog-triggered-rollback) · [Hyperdrive](https://developers.cloudflare.com/hyperdrive/)
