# GrowthBook parity inventory for cflag

This is a feature-level plan against GrowthBook's public surface as reviewed on **2026-11-30**. The baseline is its public **5.2.1** release, current API and SDK documentation, product updates, and cloud and self-hosted plan comparison. The inventory includes publicly documented Enterprise and beta capabilities. Related operations share a row when they use one interface and acceptance path. Vendor connectors and deployed SDK runtimes get separate rows where their validation differs.

The matrix estimates **behavioral parity** for cflag. The existing [first implementation spec](../implementation-spec.md) is the initial delivery slice and remains the source for its implementation requirements. Estimates are for complete row scope and are independent of licensing tiers. SDK payload, API wire, and bucket migration compatibility are called out as separate work where needed. Private GrowthBook Cloud internals and undisclosed enterprise commitments cannot be assessed from public material. [Releases](https://github.com/growthbook/growthbook/releases) · [Public API families](https://docs.growthbook.io/api/introduction) · [Plans and features](https://www.growthbook.io/pricing) · [Product updates](https://www.growthbook.io/product-updates) · [SDK compatibility matrix](https://github.com/growthbook/growthbook/blob/main/packages/shared/src/sdk-versioning/CAPABILITIES.md)

## Feature list and evaluation

| Domain | Inventory and per-feature evaluation | Features | Native primitive | Cloudflare build | Hybrid | Organizational |
|---|---|---:|---:|---:|---:|---:|
| Platform and governance | [Platform, governance, and operations](platform.md) | 24 | 2 | 15 | 5 | 2 |
| Flag delivery | [Flags and configuration](flags.md) | 28 | 5 | 22 | 1 | 0 |
| Experiments | [Delivery, lifecycle, and collaboration](experiments.md) | 30 | 1 | 29 | 0 | 0 |
| Storage and capture | [Collection, data sources, and metrics](data.md) | 34 | 2 | 29 | 3 | 0 |
| Inference | [Statistics and diagnostics](statistics.md) | 25 | 0 | 25 | 0 | 0 |
| Exploration | [Product analytics](analytics.md) | 12 | 0 | 12 | 0 | 0 |
| SDKs and developer tooling | [SDKs and agents](sdk-and-agents.md) | 39 | 2 | 10 | 27 | 0 |
| External compatibility | [Warehouse, tracker, and vendor integrations](integrations.md) | 40 | 0 | 3 | 37 | 0 |
| **Total** | | **232** | **12** | **145** | **73** | **2** |

## Matrix conventions

**Cloudflare feasibility.** Native means Cloudflare-operated infrastructure or cflag code running in Workers, Durable Objects, Cloudflare Containers, or Cloudflare's data and AI services. A browser UI served by cflag can be part of a native build. SDK parity that requires a separate app runtime, package distribution, and device certification is hybrid.

| Code | Assessment |
|---|---|
| **N** | Native primitive covers the central behavior. cflag still provides contract, integration, and tests. |
| **B** | Build the behavior on Cloudflare. The row names the custom evaluator, numerical method, query layer, governance, or UI required. |
| **H** | Hybrid. A provider, customer runtime, dataset, SDK distribution system, or upstream artifact is essential to close the row. Native work can ship an equivalent subset before external conformance. |
| **O** | Organizational. Platform controls help meet the obligation. Business owners, agreements, assessors, or staffed operations close the feature. |

**Prerequisites.** IDs are direct blockers across the matrices. A prerequisite means its relevant interface or initial working slice. A PoC may use fixtures or a stub against that interface. Production conformance needs the real dependency. A dash means the feature is a starting point. External prerequisites appear in the feasibility column as well as any internal groundwork listed by ID.

**Complexity.** 1 is one obvious boundary. 2 is a small behavior with straightforward state or integration. 3 coordinates multiple modules or needs detailed edge cases. 4 spans multiple systems, concurrency concerns, or API/UX and data semantics. 5 has substantial platform, statistical, compatibility, privacy, or correctness risk.

**Work size.** XS is a small change within an existing component. S is a bounded single-surface feature. M is a complete vertical slice with tests. L involves multiple components or a sizable interface. XL is a multi-iteration program, often with external conformance or statistical validation. Sizes estimate feature effort including necessary tests. Shared prerequisites are listed separately. Estimates are ordinal and cannot be summed into a calendar schedule without staffing and a validated implementation baseline.

**Start → modify → finish.** PoC validates the riskiest assumption. Prototype demonstrates integrated behavior using a constrained workload. MVP delivers a supported use case. Production completes compatibility, recoverability, diagnostics, and rollout evidence for the listed scope. The middle label marks where most adaptation occurs. Repeated labels mean work happens within the same phase. An MVP finish for a foundational row can be hardened by separate operating or compatibility rows. A Production finish on a hybrid or organizational row is contingent on that outside dependency.

**Frontend.** Admin means authoring, analysis, or administration UI. Client means a customer-facing runtime integration such as browser, mobile, or SSR. Both means both surfaces. A dash means no frontend implementation is required for that row. Admin features can expose an API or CLI subset before their UI lands.

### Worker ownership

These are logical roles. `API` and `JOB` correspond to the two Workers in the first spec, and `IN` starts as a named entrypoint on `API`. Other roles can start as modules or private bindings.

| Role | Ownership |
|---|---|
| `API` | cflag admin HTTP, Experiment Operator, Flag Operator, Experiment Controller, catalog and release operations |
| `APP` | Application Workers and customer runtime adapters that evaluate, serve, and instrument variants |
| `IN` | Capture, event validation, producer authorization, ingestion and replay |
| `JOB` | cflag-report, query planning, Cron and manual runs, stats, DQCs and trainers |
| `EVAL` | SDK payload delivery, proxy-equivalent contract, compatibility and remote evaluation |
| `INT` | External connectors, notifications, webhooks and vendor adapters |
| `AI` | Model routing, Data Analyst, visual tooling, MCP and agent workflow |

### Stores and flows

| Store | Relevant contents |
|---|---|
| `CAT` | Catalog DO SQLite for organization and environment policy, run/config revisions, roles, desired publish state, jobs, and DQC definitions |
| `FS` | Flagship control-plane definitions and propagated evaluated policy |
| `FACT` | Per-run DO SQLite for exposures, immutable outcomes, deduplication keys, and fact watermarks |
| `REPORT` | Completed analysis snapshots and views, initially catalog SQLite with R2 for large artifacts when needed |
| `WH` | Shared SQL store. Native path uses Basin/Iceberg as appropriate; external path uses the contracted BYO source. |
| `CACHE` | Workers Cache or KV for versioned read models, SDK payloads, and disposable lookup caches |
| `SEC` | Scoped Worker secrets or references to the credential authority |
| `OBS` | Workers logs, traces, operational counters, and Analytics Engine trends |
| `R2` | Immutable exports, payload or report artifacts, and Iceberg datasets |

## Native boundaries that affect the roadmap

- **Flagship can own the first split and evaluation.** Prerequisites, namespace exclusion, assignment persistence across revisions, and exact GrowthBook migration semantics require cflag-controlled state or evaluation. Implement the compatibility evaluator (F25) only when preserving existing SDK behavior or live assignments becomes a requirement. A second flag with an independent bucket cannot stand in for a shared namespace. [Flagship rollout semantics](https://developers.cloudflare.com/flagship/targeting/percentage-rollouts/) · [GrowthBook evaluation specification](https://docs.growthbook.io/lib/build-your-own)
- **The native warehouse can close the platform's managed-warehouse experience.** BYO feature parity still needs the customer-owned warehouses and named connector contracts (D07, D09, I17–I28 and I30–I31). Basin SQL has a supported read-only dialect and workload budgets. Incremental materialization uses a separate writer. Query portability is tested per adapter. [Basin overview](https://developers.cloudflare.com/basin/) · [Basin SQL limits](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/) · [Hyperdrive](https://developers.cloudflare.com/hyperdrive/)
- **Named clients and vendor integrations are hybrid.** External device SDKs, other edge runtimes, customer IdPs and SCIM, vendor warehouses, Slack, Datadog, dbt, bring-your-own LLMs, and similar integrations require external accounts, runtimes, or acceptance fixtures. A Cloudflare-hosted adapter is the cflag implementation path. [GrowthBook SDKs](https://docs.growthbook.io/lib) · [Integration catalog](https://www.growthbook.io/platform/integrations)
- **Statistics can be calculated on Cloudflare if cflag retains the necessary inputs.** A storage choice cannot recover unavailable pre-exposure covariates, raw distributions, crossovers, cluster membership, or policy probabilities. Use bounded Warehouse SQL plus a Worker, Wasm kernel, or Container as needed. A never-served arm with no historical support has no observed conversion or reward to reanalyze. [GrowthBook aggregate data](https://docs.growthbook.io/statistics/aggregation) · [Quantile data requirements](https://docs.growthbook.io/statistics/quantile) · [Running Containers on Workers](https://developers.cloudflare.com/containers/)
- **Commercial and assurance parity depends on owners.** Self-managed deployment outside Cloudflare, partner integrations, commercial billing, support and SLAs, and audit or regulatory arrangements have their own acceptance gates. Cloudflare infrastructure supplies technical capabilities and evidence for P21 and P22. [Cloud and self-hosted plan comparison](https://www.growthbook.io/pricing)

## Suggested delivery sequence

| Phase | Scope and exit evidence |
|---|---|
| **PoC** | Use P01, P16, F01, F03–F04 and D01 to prove the native split, acknowledged fact capture, duplicate handling, and a deterministic SQLite aggregation. Validate that the active revision seen at the edge is reflected in exposure facts. |
| **Prototype** | Wire F08, E01–E02, D02 and S01 into a running local flow. Prove the same input watermark returns identical manual and scheduled reports, including metric window boundaries and simulated dependency failures. |
| **MVP** | Close the [first implementation spec](../implementation-spec.md). Add authenticated operator commands (P02/P06 as scoped), the Workers SDK (I01), and the binary metric and basic checks (D18, S11–S13). Exercise a dedicated staging Flagship app and record the actual per-run operating envelope. |
| **Production expansion** | Harden auth, auditing and recovery first (P03, P07, P18, P19). Extend analysis semantics and metadata (D11, D16, S02) and shared historical storage (D08, D10) when needed. Then deliver advanced traffic/analytics features and independent SDK and connector work in dependency order. |

The high-leverage prereqs are E02 for repeatable analysis, D01/D02 for trusted facts, D16/S02 for metrics and inference, and I02/I04/F25 for compatibility clients. D07 gates BYO source adapters. I44 gates the named tracker mappings. Keep the native experiment MVP independent of those ecosystem projects.

## What counts as parity

- Use deterministic reference fixtures for assignment, rule ordering, version transitions, eligible exposure, attribution, and each supported statistical method. Include migration vectors for both legacy and current SDK behavior when claiming compatibility.
- Validate each applicable endpoint and SDK profile against the public contract. Record the supported version, configuration limits, and any intentional behavioral differences. SDK features upstream vary by platform.
- Require at least one representative end-to-end fixture for each native and hybrid data/compute path. Validate pagination, async job failures, retries, replay, tenant scoping, and performance at the stated operating envelope.
- For UI rows, verify the outcome a user can achieve, including permissions, evidence, and error recovery. Build cflag's own interface for that workflow.
- Mark each row ready only after its documented dependencies and relevant native, external, or organizational checks pass.
