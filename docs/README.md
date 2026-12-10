# cflag backend design

Design notes for a Flagship-compatible, local-first experiment system on Workers Paid. Production flag evaluation stays in the application Worker. Local development can exercise flag evaluation, collection, and reporting with local bindings. This design assumes a same-account Cloudflare deployment and a D1-free starting point. Product behavior and upstream source were reviewed on 2026-11-30.

## Decisions

- **Delivery** uses Flagship's native binding for the fixed two-arm slice. The API orchestrates publication through Flagship's management API; Catalog owns intent and fenced confirmation. Broader A/B/n and lifecycle controls are future design.
- **Application data** lives in SQLite in one Durable Object per project and environment. It holds the experiment catalog and publishes, including the desired revision of each run. Authentication comes from the HTTP entry point's identity provider.
- **Experiment facts** live in one SQLite Durable Object per experiment run initially. Raw exposures and outcomes remain available for diagnostics and reanalysis. First exposure and metric inputs are derived views or tables.
- **Analytics and inference:** Facts computes SQLite aggregates, the private job Worker orchestrates scheduled and on-demand jobs, and Catalog computes statistics and atomically settles the snapshot, job and latest pointer. Read APIs serve completed snapshots.
- **Shared SQL** is an optional adapter. Start with run-local SQLite. Add a shared store when the product needs recurring joins across experiments, reusable customer history, or scans that exceed the ingestion budget.
- **Operations telemetry** can use Workers logs, traces, and Analytics Engine. Keep experiment records on an acknowledged, deduplicated path.

~~~mermaid
flowchart LR
    U[Admin client] --> HTTP[Public HTTPS API]
    HTTP --> CAT[Project catalog DO]
    HTTP -->|Publish and read back| FS[Flagship management API]
    FS -->|Propagated rules| FW[Application Worker]
    FW -->|Private producer binding| CAP[Capture entrypoint]
    CAP -->|Confirmed managed run| CAT
    CAP -->|Atomic append| ED[Experiment Facts DO]
    HTTP -->|Request refresh| JOB[Private analysis Worker]
    CRON[Cron] --> JOB
    JOB -->|Read aggregate| ED
    ED -. Optional export .-> WH[Shared SQL store]
    JOB -. Optional queries .-> WH
    JOB -->|Aggregate and lease token| CAT
    CAT -->|Compute and settle| SNAP[Versioned result snapshot]
    HTTP -->|Read latest| CAT
~~~

## Design notes

The [initial architecture and seam inventory](design/initial-seams.md) records current authority, evidence scope, the independent slice, and open integration gates. The [decision register](design/phase-12-adr-register.md) records scoped dispositions and unresolved approvals.

| Note | Scope |
|---|---|
| [Implementation spec](implementation-spec.md) | First slice for Flagship A/B, SQLite event capture, and on-demand and Cron reporting |
| [cflag features](src/features/README.md) | What the first slice delivers and how to use its contracts |
| [GrowthBook parity inventory](parity/README.md) | Per-feature feasibility, dependencies, estimates, phases, frontend, Workers, and data impact |
| [GrowthBook backend architecture](reference/growthbook/architecture.md) | Control and data flow, with walkthroughs of Express, MongoDB, query runners, and the Python statistics engine |
| [Worker boundaries](src/workers/README.md) | HTTP and RPC, operators, bindings, jobs, authority, and failure handling |
| [Data stores](src/data/stores.md) and [capacity estimates](src/data/estimates.md) | Storage alternatives, warehouse decision, and sizing model |
| [Data schemas](src/data/contracts/schemas.md) and [flows](src/data/contracts/flows.md) | Application records, facts, snapshots, sharding, and exports |
| [Collection](src/capabilities/collection.md) | Worker SDK equivalent, event contract, and why each field is needed |
| [Experiments and steering](src/capabilities/experiments-steering.md) | API, revisions, fixed and adaptive routing, holdouts, interleaving, and offline modes |
| [Analytics and statistics](src/capabilities/analytics-statistics.md) | Query interface, job flow, engines, Wasm tradeoffs, and estimator input requirements |

## Initial delivery slice

A project can configure a fixed split, publish it to a development Flagship app, and record eligible exposures and one outcome using a stable unit ID. A repeated publish reconciles to the same revision. A retry of an event preserves one delivery record, and a later exposure to another arm stays visible. Both a scheduled refresh and an explicit refresh produce the same result for the same fact watermark and analysis configuration. A browser can read the latest complete snapshot and its data-quality checks.

Representative traffic and row widths should determine when to enable shared SQL. Statistical reference fixtures should determine when an alternate engine is ready to serve results.
