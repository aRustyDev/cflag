# Flags, configuration, and delivery rules

Flagship supplies several runtime primitives. cflag owns behavioral parity where GrowthBook composes or governs those primitives. See the [matrix conventions](README.md).

## Authoring and evaluating flags

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| F01 | Flag CRUD, defaults, enablement, typed variants and remote JSON | N — Flagship API and binding plus cflag catalog | P01 | 2 | M | PoC → MVP → MVP | Admin | API, APP | CAT managed flag link and variant schema → FS definition |
| F02 | Advanced attribute targeting and rule ordering | N — Flagship supports common predicates, logical groups and ordered rules | F01 | 3 | M | Prototype → MVP → Production | Admin | API, APP, EVAL | CAT targeting AST and attribute schemas → FS ordered rules |
| F03 | Forced values, staged percentage and fixed per-arm splits | N — native ordered rules and cumulative thresholds | F01 F02 | 2 | M | PoC → MVP → MVP | Admin | API, APP | CAT weights and coverage → FS rollout buckets |
| F04 | Local Workers flag evaluation, fallbacks and evaluation details | N — native Flagship binding and typed fallback | F01 | 2 | S | PoC → MVP → MVP | — | APP | FS cached policy + targeting context → decision metadata |
| F05 | JSON/schema validation for types, enums, bounds and published schema | B — validate in the compiler and serve schema artefacts | F01 P07 | 3 | M | Prototype → MVP → Production | Admin | API, APP | CAT schema version → validation, FS typed values, R2 schema export |
| F06 | Multi-project flags and visibility by environment | B — catalog references plus publication scopes | P03 P04 F01 | 3 | M | Prototype → MVP → Production | Admin | API, EVAL, APP | CAT shared flag grants → FS app mappings and payload filters |
| F07 | Flag drafts, revision diff and history | B — immutable catalog revisions | F01 P07 | 3 | M | Prototype → MVP → Production | Admin | API | CAT draft, revision and audit history |
| F08 | Publish, reconcile, and rollback to an earlier definition | B — durable intent then Flagship API change with read-back | F07 F01 | 4 | L | PoC → MVP → MVP | Admin | API, JOB | CAT publish intent, digest and audit → FS live definition |
| F09 | Kill switch and emergency flag disable | N — native disable returns default. Account for propagation. | F01 F08 | 2 | S | MVP → MVP → Production | Admin | API, APP | CAT actor and desired state → FS disabled/default |
| F10 | Scheduled flag changes | B — Cron or Workflows with durable intent | F08 E02 | 3 | M | Prototype → MVP → Production | Admin | API, JOB | CAT schedule and execution lease → FS publish |
| F11 | Ramp schedules and reusable ramp templates | B — timed controller publishes cumulative steps | F10 F03 | 4 | L | Prototype → MVP → Production | Admin | API, JOB | CAT ramp steps, templates, effective revision and pause state → FS |
| F12 | Safe rollout with watched metrics and auto-rollback | B — publish only from versioned guardrails and a valid job result | F11 S16 E02 | 5 | XL | PoC → Prototype → Production | Admin | API, JOB | REPORT guardrail result → CAT rollback intent → FS |
| F13 | Saved audiences, nested saved groups and group revisions | B — compile reusable predicates with validation and scheduling | F02 F07 | 3 | L | Prototype → MVP → Production | Admin | API, EVAL | CAT group predicate, dependency graph and revision → FS rules |
| F14 | Remote saved groups with millions of IDs | B — membership service using sharded KV, R2 and suitable indexing. Avoid embedding lists in Flagship rules. | F13 D08 | 5 | XL | PoC → Prototype → Production | Admin | API, EVAL, APP | R2 group imports, KV/DO membership index, CAT versions → evaluated context |
| F15 | Flag-level and rule-level prerequisites | B — evaluate a dependency graph in the SDK or policy Worker | F02 F08 | 4 | L | Prototype → MVP → Production | Admin | API, EVAL, APP | CAT dependency graph and versions → policy evaluation |
| F16 | Mutual exclusion and namespace ranges | B — common namespace hash and range allocator across independent flags | F03 F04 | 4 | L | Prototype → MVP → Production | Admin | API, APP, EVAL | CAT namespace allocations → SDK bucket → exposure |
| F17 | Sticky assignment across policy or identity changes | B — runtime sticky store and identity fallback | F04 D05 | 4 | L | PoC → Prototype → Production | Admin | APP, EVAL, IN | DO/KV-compatible assignment adapters and identity mapping → decision and FACT |
| F18 | Feature simulation, default/forced QA, archetypes | B — run the policy preview on supplied attributes | F02 P10 | 3 | M | Prototype → MVP → Production | Admin | API, EVAL, APP | CAT archetype, preview input, policy revision and reason output |

## Governance and shared configurations

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| F19 | Flag archive and stale flag detection | B — catalog lifecycle and usage rules | F07 D04 | 3 | M | Prototype → MVP → Production | Admin | API, JOB | OBS usage + CAT last change, archive and exposure references |
| F20 | Flag code references and cleanup hints | H — source system or CI must supply repository data | F19 I29 | 3 | M | Prototype → MVP → Production | Admin | API, INT | SCM scan output → CAT code references and cleanup status |
| F21 | Custom validation hooks for flags and other writes | B — typed sandboxed hooks or controlled external callbacks | F05 P09 P07 | 5 | L | PoC → Prototype → Production | Admin | API, INT | CAT hook scope, validators, outcomes and invocation audit |
| F22 | Reusable constants and references with review/history | B — resolve constants in the compiler | F05 F07 | 4 | L | Prototype → MVP → Production | Admin | API, EVAL | CAT constants, reference graph and revisions → compiled configuration |
| F23 | Structured configs, inheritance, lineage and schema drift | B — resolve and version in the compiler with reference validation | F05 F22 | 5 | XL | PoC → Prototype → Production | Admin | API, EVAL | CAT configs, inheritance, schema drift and references → FS JSON/R2 artefacts |
| F24 | Multi-entity releases, group changes and approval manifests | B — coordinate one cflag revision and reconcile Flagship writes | F08 F13 F22 F23 P09 | 5 | XL | PoC → Prototype → Production | Admin | API, JOB, EVAL | CAT release manifest, resource revisions and publish ledger → FS/R2 |
| F25 | Existing GrowthBook hash and payload compatibility | B — dedicated evaluator with upstream fixtures for migrated clients | F02 F03 F04 | 5 | XL | PoC → Prototype → Production | — | EVAL, APP, API | CAT legacy mapping → compiled payload, golden SDK fixtures and exposure identity |
| F26 | Sparse JSON patching and rule composition | B — compile effective values or apply ordered patches in cflag evaluator | F05 F02 | 4 | L | Prototype → MVP → Production | Admin | API, EVAL, APP | CAT patch operations and ordered rules → evaluated JSON value |
| F27 | Feature revision approvals specific to flags or environments | B — reuse approval engine for flag, group and config mutations | F07 F08 P09 | 3 | M | Prototype → MVP → Production | Admin | API, JOB | CAT scoped approval, revision digest, review decision and audit |
| F28 | Dry-run evaluation, variant reason and flag debugging tools | B — structured trace of the evaluated rule and policy source | F04 F18 | 3 | M | Prototype → MVP → Production | Both | API, EVAL, APP | CAT revision and trace model, ephemeral debug context and diagnostic output |

[GrowthBook plan comparison](https://www.growthbook.io/pricing) · [GrowthBook release notes](https://github.com/growthbook/growthbook/releases) · [GrowthBook API families](https://docs.growthbook.io/api/introduction) · [GrowthBook SDK evaluation spec](https://docs.growthbook.io/lib/build-your-own) · [Flagship targeting](https://developers.cloudflare.com/flagship/targeting/) · [Flagship limits](https://developers.cloudflare.com/flagship/reference/limits/) · [Flagship propagation](https://developers.cloudflare.com/flagship/concepts/#flag-propagation)
