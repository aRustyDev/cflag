# Platform, governance, and operations

GrowthBook's hosted and self-managed offerings include account administration, release governance, security, and operational commitments. The Worker names below refer to cflag roles. See the [matrix conventions](README.md).

## Control plane and identity

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| P01 | Organization, project, default environments and settings catalog | B — versioned SQLite catalog per scope | — | 2 | M | PoC → MVP → MVP | Admin | API | CAT org, project, environment, settings and repository contracts |
| P02 | Staff login, sessions and invited members | N — Access authenticates, cflag stores membership | P01 | 2 | M | PoC → MVP → MVP | Admin | API | Access JWT → CAT actor and invitation records |
| P03 | Custom roles, teams and project/environment permissions | B — enforce roles at API and RPC boundaries | P02 | 4 | L | Prototype → MVP → Production | Admin | API, IN, JOB, EVAL | CAT grants, membership and resource policy |
| P04 | Custom environments and deployment scoping | B — Flagship app and bindings per environment | P01 F01 | 3 | M | Prototype → MVP → Production | Admin | API, APP, EVAL | CAT environment mapping → FS app → SDK distribution |
| P05 | Machine, organization, personal and SDK credentials | B — scoped key issuance, hashing, rotation and revocation | P02 | 4 | L | Prototype → MVP → Production | Admin | API, EVAL, IN | SEC signing material, CAT token scope and rotation audit |
| P06 | Versioned REST API, OpenAPI, pagination and idempotency | B — Workers HTTP API with typed domain operations | P01 P02 | 3 | L | PoC → MVP → MVP | — | API | CAT idempotency, request contracts and cursor schemas |
| P07 | Audit journal and activity history | B — append policy changes in the owning DO transaction | P01 P02 | 3 | M | Prototype → MVP → Production | Admin | API, JOB, INT | CAT immutable actor/change/effect events |
| P08 | Exportable audit logs and event search | B — signed R2 exports and scoped queries | P07 D08 | 3 | M | MVP → Production → Production | Admin | API, JOB | CAT audit → R2 manifests and queryable audit facts |
| P09 | Release approval policies and separation of duties | B — DO state machine and approval checks | P03 P07 | 4 | L | Prototype → MVP → Production | Admin | API, JOB | CAT approvals, approvers, diff digest and expiry |
| P10 | Scoped custom fields, tags and metadata definitions | B — schema plus typed catalogs | P01 | 2 | M | Prototype → MVP → Production | Admin | API | CAT custom field schemas, option values and entity references |
| P11 | OAuth/OIDC federation and corporate SSO | H — Access can broker a customer IdP | P02 P03 | 4 | L | Prototype → MVP → Production | Admin | API | External IdP → Access → CAT organization and group claims |
| P12 | SCIM user and group provisioning | H — needs the customer's provisioning system and contract tests | P03 P11 | 4 | L | Prototype → MVP → Production | Admin | API, INT | IdP SCIM → CAT user/group lifecycle and reconciliation log |
| P13 | Multi-tenant hosted or self-managed installations | B — tenancy is additional to a single-scope deployment | P01 P03 P04 | 5 | XL | PoC → Prototype → Production | Admin | API, EVAL, IN, JOB, INT | CAT tenant directory, scoped bindings, per-tenant data isolation |
| P14 | Per-plan quotas, usage reporting and entitlements | B — cflag owns quotas and metering | P05 P07 P13 D28 | 4 | L | Prototype → MVP → Production | Admin | API, JOB, IN, EVAL | CAT grants and limits, OBS usage, export or billing ledger |
| P15 | Commercial subscriptions, invoices and payments | H — integrate an external payment service if offered | P14 | 4 | L | Prototype → MVP → Production | Admin | API, INT | Provider webhooks → CAT subscription and invoice references |

## Deployment, governance and operations

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| P16 | Cloudflare-native deployment and local offline development | N — cf, local Flagship and DO bindings, Cron fixtures | P01 | 2 | M | PoC → MVP → MVP | — | API, APP, JOB | FS dev store, isolated SQLite and environment manifests |
| P17 | Existing GrowthBook-style Docker, Helm and Kubernetes self-hosting | H — portable artifacts and customer runtime required | P01 P06 D07 F25 | 5 | XL | PoC → Prototype → Production | — | API, EVAL, JOB | External container images, storage adapters, scheduler and deployment manifests |
| P18 | Observability, job recovery, backup/restore drills and limits | B — DO, Workers logs/traces and R2 recovery tooling | P16 D01 E02 | 4 | L | Prototype → MVP → Production | Admin | API, APP, IN, JOB, EVAL | OBS traces/alerts, CAT leases, FACT restore and R2 manifests |
| P19 | Privacy controls, retention, deletion and tenant isolation | B — application must carry consent, deletion and retention through each store | P03 D01 D06 | 5 | XL | PoC → Prototype → Production | Admin | API, IN, JOB, INT | CAT policy → FACT, WH, R2 and configured external deletion paths |
| P20 | Region and data-residency controls | H — scoped native deployments plus external source and model residency | P13 P19 D08 | 5 | XL | PoC → Prototype → Production | Admin | API, IN, JOB, INT, AI | CAT region policy → jurisdiction-specific DO/R2, WH and external endpoints |
| P21 | SOC 2 evidence/certification, BAA and regulatory program | O — technical controls contribute evidence, contracts and assurance require owners | P07 P08 P18 P19 P20 | 5 | XL | Prototype → MVP → Production | — | API, JOB, INT | CAT evidence references, audit exports and organizational controls |
| P22 | Availability SLA, support channels, training and response times | O — production SLO tooling helps, service commitment needs staffed operations | P18 | 4 | XL | Prototype → MVP → Production | Admin | API, JOB | OBS SLO/error budget, incident records and external support system |
| P23 | Backup export, upgrades and migration compatibility | B — versioned SQLite and portable R2 exports | P16 P18 | 4 | L | Prototype → MVP → Production | — | API, IN, JOB | CAT/FACT schema versions → backups, migrations and restored copies |
| P24 | Administrator and analyst application shell | B — original UI on Workers Static Assets and scoped APIs | P02 P06 | 3 | M | Prototype → MVP → Production | Admin | API | CAT user settings, project navigation and API view models |

[GrowthBook plans and governance](https://www.growthbook.io/pricing) · [Self-hosting](https://docs.growthbook.io/self-host) · [Public API](https://docs.growthbook.io/api/introduction) · [Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) · [Cloudflare Containers](https://developers.cloudflare.com/containers/)
