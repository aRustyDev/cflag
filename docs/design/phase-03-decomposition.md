# Revised Fulcrum decomposition

Status: working design, 2026-12-09; independent review pending. Scope: production target for the cflag repository at `20765ed86ebf2c72b89fa086860d0d5512cea8404f6e44754178d6f89fa22293`. The [initial seam inventory](initial-seams.md) and [implementation specification](../implementation-spec.md) retain requirements and feature IDs. Phase-two analysis recommends these boundaries; this is not an implemented split, deployment authorization, or production qualification. Historical [staging evidence](../staging-evidence.md) is limited to its synthetic candidate `7bb39af`, environment, workload and dates, not this revision or production.

[Phase-four Worker and component specifications](phase-04-worker-specs.md) expand these boundaries.

## Current and proposed composition

Today the API Worker exports `ExperimentCatalog`, `ExperimentFacts` and private Capture; the separate ReportRunner Worker is bound to both DO namespaces. The API performs Flagship publication. For managed runs, Capture synchronously checks Catalog's confirmed and ledger-initialized run before appending to Facts. When explicitly enabled, a matching PoC fixture resolves its run locally instead of that lookup. Facts produces the aggregate, Runner fetches and submits it, and Catalog computes and atomically settles the snapshot, job and latest pointer. [Configuration](../../cloudflare.config.ts), [capture and Catalog](../../workers/api/index.ts), [facts](../../workers/api/facts.ts), [runner](../../workers/report/index.ts), and [settlement](../../workers/api/jobs.ts) are baseline evidence.

```mermaid
flowchart LR
  Op[Scoped operator] --> API[Public API / authorization]
  App[Application / native Flagship] -->|private producer binding| Cap[Capture]
  API --> Cat[Catalog DO: intent, jobs, snapshots]
  Cap -->|managed run: confirmed lookup| Cat
  Cap -->|atomic append / receipt| Facts[Facts DO per run]
  API -->|claimed intent| Pub[Private Publisher: conditional split]
  API -->|initialize claimed run| Facts
  API -->|fenced ledger marker| Cat
  Pub -->|manage and read back| Flag[Flagship management API]
  Pub -.-> Obs[Observed result]
  Obs -.-> API
  API -->|fenced settlement| Cat
  API -->|private kick| Run[Private ReportRunner]
  Cron[Cron] --> Run
  Run -->|pinned aggregate| Facts
  Run -->|aggregate and lease token| Cat
  Cat -->|latest completed snapshot| API
```

The diagram is proposed: Catalog, Facts and Capture may remain hosted by API initially. The Publisher is recommended only if credential isolation and its private binding can be established and qualified; until then API remains publisher. Catalog alone issues and audits immutable intents and confirms with the current fencing token. In the proposed extraction, API remains the publication orchestrator: it claims the intent, initializes the run in Facts, and records Catalog’s ledger-initialized marker under the claim token before invoking Publisher. Publisher executes the fixed claimed definition and returns its observed result for Catalog’s fenced settlement; it does not initialize Facts or independently claim or settle intent. An initialization conflict settles as conflict; an expired claim cannot mark the ledger or confirm. Publisher can only execute the claimed definition for its configured app and read back its digest; ambiguous responses require readback, mismatches conflict, and expired claims cannot settle. Keep the Flagship runtime binding as the sole assignment authority; no synchronous assignment service is introduced. App owns subject derivation, business action and actual outcome. Facts owns atomic acceptance, deduplication and receipts. Catalog owns policy, jobs, calculation, snapshots and latest pointer; Runner has no authority to settle without a live lease. A split must not create a second writer for managed flags or authoritative data.

| Boundary | Entry and authorization | Failure / qualification |
|---|---|---|
| API → Catalog | Verified Access identity, scoped operator, actor/action/body idempotency; internal namespace binding | Reject unauthorized scope and changed same-key body; preserve audit and intent. |
| API → Publisher → Flagship | Private binding, fixed claimed intent and app-scoped management credential; Catalog fences result | Qualify actual token scope and permissions. Read back after timeout; retry only same intent. Publisher is a capability, not an unrestricted admin API. |
| App → Capture → Catalog → Facts (managed runs) | Private binding supplies producer identity; current allowlist is broader than producer/run/tenant authorization | Catalog outage can prevent capture even if Facts is healthy. Before Deja admission enforce and test producer-to-run/tenant authorization, revocation and cross-run denial. Preserve exact replay after ambiguous response. |
| API/Cron → Runner → Facts/Catalog | Private kick or schedule; Catalog lease, pinned cutoff and watermark | Retry same pinned inputs; stale token cannot complete. Previous complete snapshot stays readable after failure. |
| Deja → Fulcrum | Provisional; no accepted transport, account scope or trust contract | Board availability during Fulcrum outage is a separate gate. Decide exposure trigger and render semantics, stable IDs and occurrence times, payload, outbox and durable retry owner, retention, authorization, lost-reply reconciliation and fallback bilaterally. Deja intent, accepted Fulcrum receipt and actual render are distinct. Current fixture waits for receipt; asynchronous Deja must not be represented as satisfying that contract without a decision. |

## Deployment decisions and platform alternatives

| Choice | Decision and tradeoff / qualification |
|---|---|
| Private Publisher | Conditional recommendation: isolates management credential and reduces API privileges, but adds a failure boundary. Verify scoped credential, lease and readback behavior, propagation and independent deployment. |
| Split Capture, Facts or Catalog | Conditional on measured scaling, fault isolation or privilege benefit and a tested migration. Managed Capture still depends synchronously on Catalog unless a separately designed consistency contract replaces that lookup. Avoid sharding Facts without a measured need and a new aggregate, ordering and deduplication contract. |
| Durable Objects | Retain Catalog transactional intent, audit and settlement, and per-run Facts atomic acceptance and receipt. Cross-object operations are not one transaction. |
| Queues / Workflows | Candidate wake-up or orchestration only; duplicate delivery, retry and ambiguous completion must use existing idempotency and fencing. Neither becomes receipt authority nor implies cross-store exactly-once. Compare operational limits and cost with Cron before adoption. |
| D1 / KV / R2 | D1 could hold separately owned metadata only after consistency and migration design; KV may hold non-authoritative hints, never confirmed policy or receipts; R2 may hold backups after restore, retention, encryption and deletion are qualified. None replaces atomic DO writes by assumption. |
| K2 / Basin | Optional downstream analytics or aggregation after identity grain, ordering, replay, lineage, retention and equivalence are proven. Keep Facts as receipt authority and do not claim current equivalence. |

Phase-two evidence checked 2026-12-09: [Flagship Beta](https://developers.cloudflare.com/changelog/post/2026-05-26-public-beta/), [app-scoped tokens](https://developers.cloudflare.com/changelog/post/2026-08-26-app-scoped-tokens/), [DO migrations](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/), [Queue delivery](https://developers.cloudflare.com/queues/reference/delivery-guarantees/), [K2 limits](https://developers.cloudflare.com/k2/platform/limits/), and [Basin Pipelines](https://developers.cloudflare.com/basin-pipelines/). These references do not establish account eligibility, particular quotas, exact permission scopes, performance or cost for this deployment. Compare current official guarantees and workload costs before selecting an alternative.

## Ownership, rollout and recovery

DO namespaces and classes currently belong to API. A separate Worker cannot be assumed to inherit their identity or stored data by changing a binding. Before moving ownership, establish supported namespace/class migration and binding semantics for the account, preserve object names and data, rehearse live traffic and mixed-version compatibility, and test rollback and restoration. Specify cutover, old/new writer fencing, reads during transition, state and schema compatibility, and reversal. Keep old ownership if the proof fails; do not silently create empty namespaces. Backups must also establish whether acknowledgements after the backup can be independently recovered; restoration to an older point alone can lose acknowledged facts. Cleanup must not destroy the last valid copy before recovery and reconciliation are checked.

A provisioner controls infrastructure and binding setup; it is distinct from runtime principals. The operator is limited to authorized project/environment actions. The Publisher holds only the scoped Flagship management credential needed for the claimed application, Capture identifies and authorizes each producer and run, and Runner receives only the bindings needed for aggregate retrieval and fenced completion. Exact provider permissions, issuance owner, scope, rotation, expiration and revocation remain qualification work; application roles do not establish Cloudflare control-plane permissions. Never infer cross-account service-binding support.

## Independent bootstrap and teardown

For a fresh environment, an operator supplies an eligible account and tier, initial authorized identity, state backend, scoped secrets and management credential; provisions namespaces, bindings, API, runner, native Flagship and fixture; configures Access; then checks publication readback, native evaluation, capture and exact replay, report completion and cross-run denial. Terraform/OpenTofu or documented self-service operations are preferred where provider coverage and permission scopes are verified. Local setup is described in the [README](../../README.md); the [pilot](../staging-pilot.md) describes hosted prerequisites and proposed cleanup. C-001 covers isolated local and hosted topology: each environment has its own scoped configuration, Worker bindings and state namespaces; local synthetic verification and hosted setup have separate evidence and qualification. API binds the private ReportRunner while ReportRunner binds the API-owned Catalog and Facts namespaces, so this is a binding cycle rather than a simple deployment order. For fresh bootstrap, stage or coordinate deployment of both Workers and namespace exports with admission and Cron disabled, using a provider-supported cyclic binding procedure that must first be qualified. Verify API-to-Runner invocation and Runner-to-Catalog/Facts access in the intended environment, then enable traffic and Cron. If the provider cannot establish the cycle, retain a gated bootstrap design until a supported staged mechanism is tested; do not assume deployment order alone resolves it. Fresh-account, provider coverage, Beta eligibility and support-independent hosted setup are not proven. If a required provider intervention cannot be eliminated, narrow or defer that capability rather than claim independence; the local synthetic slice remains available without hosted credentials.

Rollback stops admission and scheduling, drains requests and leases, reconciles uncertain publication and receipts, preserves required redacted evidence and verifies the remaining authoritative state before removing resources. Teardown removes managed flags, data, bindings and credentials in dependency order and reads back the intended scope and adjacent-run isolation. The pilot cleanup is proposed, not executed evidence. Application readback does not prove point-in-time recovery expiry or provider-side physical disposal; those guarantees, independent recovery, deletion and credential revocation remain open gates with owners to be assigned.

Qualification must exercise publication response loss and divergent readback, duplicate and changed-payload replay, stale leases, cross-run denial, Catalog outage during managed capture and the explicitly enabled local fixture path, Deja board availability during Fulcrum outage, namespace cutover and rollback, and restore after acknowledged writes. No review verdict is asserted by this document.
