# Phase 8: independent forward-stage draft

Status: draft for independent review; future implementation and qualification, not evidence that any stage has passed. Scope is fixed two-arm, first-exposure binary conversion. Inputs: frozen baseline `9182130729f1eb2fe4f7163d9d60c9c336f41c17f575c028a16513edc80023a4`, [implementation specification](../implementation-spec.md), [Worker specifications](phase-04-worker-specs.md), [data inventory](phase-05-data-inventory.md), [permissions](phase-05-permissions.md), [runtime analysis](phase-06-runtime-analysis.md), the original issue snapshot and digest set, and the independent Phase 8 plan. The 73 original draft files match their recorded SHA-256 digests. Stage claims below are acceptance targets unless explicitly identified as historical evidence.

## Baseline and first useful slice

The local PoC uses three TypeScript Workers: a synthetic application fixture evaluates native Flagship, awaits Capture through the API Worker before applying behavior, and separately records conversion; API owns Catalog and per-run Facts SQLite Durable Objects; private Runner and scheduled smoke read a pinned aggregate. A fixed cutoff and sequence watermark make the result reproducible. Local fixtures and state are isolated, with no remote account or bindings. Exercise 100% and 40% coverage; unseeded, mismatched and disabled baseline behavior; restart; precommit failure; lost postcommit response; exact replay and changed-body rollback. W-001–003 deliver the initial working and observed loop. Existing smoke scripts are baseline artifacts, not a fresh test result for this draft.

**Source discrepancy:** [implementation specification](../implementation-spec.md) assigns the pure TypeScript statistics module to Runner. In frozen [Runner](../../workers/report/index.ts), Runner claims the job, pins the watermark and reads Facts aggregate, then submits it to Catalog; frozen [report jobs](../../workers/api/jobs.ts) compute statistics and atomically settle the snapshot, job and latest pointer in Catalog. Preserve this actual boundary until an owned implementation decision and compatible migration establish otherwise; do not report the spec as implemented. Subject rows remain in Facts. A future Rust-only Wasm pure Catalog kernel is optional and requires paired correctness, CPU, latency, memory and boundary-cost measurements before adoption.

## Exact original issue graph

The original snapshot identifies 24 issues and 48 direct blocker edges. A semicolon separates issues; each arrow points to its complete set of direct blockers. These are inherited links, not newly proposed dependencies.

| Issue | Direct blockers | Issue | Direct blockers |
| --- | --- | --- | --- |
| [W-001](https://github.com/aRustyDev/cflag/issues/8) | ∅ | [W-013](https://github.com/aRustyDev/cflag/issues/17) | W-009 |
| [W-002](https://github.com/aRustyDev/cflag/issues/9) | W-001 | [W-014](https://github.com/aRustyDev/cflag/issues/21) | W-006, W-010, W-013 |
| [W-003](https://github.com/aRustyDev/cflag/issues/10) | W-001 | [W-015](https://github.com/aRustyDev/cflag/issues/22) | W-011, W-012, W-013, W-014 |
| [W-004](https://github.com/aRustyDev/cflag/issues/11) | W-001 | [W-016](https://github.com/aRustyDev/cflag/issues/23) | W-015 |
| [W-005](https://github.com/aRustyDev/cflag/issues/13) | W-002, W-004, W-006 | [W-017](https://github.com/aRustyDev/cflag/issues/24) | W-015, W-016 |
| [W-006](https://github.com/aRustyDev/cflag/issues/12) | W-003, W-004 | [W-018](https://github.com/aRustyDev/cflag/issues/25) | W-017 |
| [W-007](https://github.com/aRustyDev/cflag/issues/15) | W-002, W-005, W-006 | [W-019](https://github.com/aRustyDev/cflag/issues/26) | W-005, W-018 |
| [W-008](https://github.com/aRustyDev/cflag/issues/16) | W-004, W-005 | [W-020](https://github.com/aRustyDev/cflag/issues/27) | W-017, W-019 |
| [W-009](https://github.com/aRustyDev/cflag/issues/14) | W-006 | [W-021](https://github.com/aRustyDev/cflag/issues/28) | W-017, W-019 |
| [W-010](https://github.com/aRustyDev/cflag/issues/18) | W-008, W-009 | [W-022](https://github.com/aRustyDev/cflag/issues/29) | W-017, W-021 |
| [W-011](https://github.com/aRustyDev/cflag/issues/19) | W-007, W-010 | [W-023](https://github.com/aRustyDev/cflag/issues/30) | W-018, W-019, W-020, W-021, W-022 |
| [W-012](https://github.com/aRustyDev/cflag/issues/20) | W-004, W-006, W-010 | [W-024](https://github.com/aRustyDev/cflag/issues/31) | W-016, W-023 |

## Prototype: managed local workflow

W-004–011 replace the fixture-only path with managed draft, publish and report operations. API produces immutable Catalog claim and initializes Facts, then records a fenced marker, reads or creates the Flagship definition and reads it back before fenced Catalog settlement. A provider side effect may outlive its lease; a later confirmation records a launch warning without changing the schedule. A divergent definition is conflict, not success.

The application consumes native Flagship assignment using the same HMAC-scoped targeting key: cumulative control coverage/2, treatment coverage and default excluded. Enroll only SPLIT or treatment TARGETING_MATCH at 100%, with matching schema, run, revision, window, arm and variant. Both arms await acknowledged exposure before behavior; retries reuse decision, ID and time, apply one business effect, and conversion separately references a verified exposure. Capture accepts 1–50 facts and at most 64 KiB, verifies producer/run scope and atomically records producer ID and digest for replay. Unknown or foreign runs allocate no state.

Manual and Cron producers submit the same report contract to Runner; Catalog claims a lease and pins cutoff and watermark before Facts supplies the aggregate. Catalog atomically completes immutable snapshot, job and latest pointer. Verify identical manual/Cron inputs, deterministic first-exposure ties and ordering, crossover, lost kickoff, expired claim, stale completion and readable previous snapshot after failure. Exit on a complete local A/B workflow with recorded receipts and report comparisons. Retire the PoC resolver, confirmation and raw/smoke shortcuts from serving when the managed path is proven; keep gated test code. Preserve state or migrate only under an explicit verified mapping; otherwise discard isolated synthetic state.

## MVP: hosted fixed A/B qualification

W-012–017 promote the managed producer and consumer contracts into an isolated hosted pilot. Operators bootstrap scoped infrastructure and validate actual Access JWT and actor/scope; independently qualify producer-to-run authorization, including negative, revoked and adjacent-run cases. Verify management readback and lagged native assignment. Reference-check SRM, maturity, crossover, launch warnings and Newcombe intervals; check fresh late rejection versus duplicate acknowledgement and final snapshot supersession. Exit requires reproducible receipts and observed authenticated end-to-end behavior, not local results alone.

Run the candidate 100,000-fact acknowledged workload both with and without report contention; record receipt counts, retries, CPU and latency distributions, duration, storage bytes and SQL accounting, along with version and environment. Historical synthetic staging numbers at `7bb39af` apply only to that candidate; they do not demonstrate a real alert failure or an executed seven-day cleanup. Remove benchmark actor, binding and route after the test; independently verify authenticated stats 404, denial and retained snapshots after deployment. Record measured limits and retention procedure, with gaps assigned before handoff.

## Production and extension

W-018–023 require approved actors and auditable controls. Pause fresh enrollment at an acknowledged boundary while preserving eligible lineage; resume only under the same policy within the valid window, and make stop terminal. Retain prior snapshots. Specify exact alert thresholds and prove alert delivery for capture/report failures and variation mismatches. Before reopening after failure, reconcile Flagship and Catalog intent, Facts receipts, fixture business effects, pinned jobs and snapshots, including adjacent runs. Qualify retention, privacy and retry boundaries, canary and rollback to a prior version. Production configuration and naming remain open gaps.

Per-DO point-in-time recovery alone does not prove recovery of post-bookmark acknowledgements. A stronger promise requires independently recoverable payloads and receipts and a disposable primary-loss rehearsal; otherwise approve a narrower RPO/RTO or hold the release. W-024 is post-release, timeboxed generalized metric/shared-history feasibility, contingent on its original blockers and evidence. Publisher, Deja integration and broader GrowthBook parity are separate conditional work: name producer, consumer, versioned contract, ownership and qualification before use; no dependency on them is assumed for this fixed A/B slice.

## Stage bootstrap, transitions and cleanup

Each stage has an independently usable fresh-environment path. Before execution, an accountable operator inventories account/tier, owners, resource names, credential scopes and expiry, state backend, rollback boundary, synthetic identities and existing live obligations. Provision via self-service OpenTofu/Terraform where supported, otherwise documented API or dashboard; establish initial operator identity, secrets, Catalog/Facts and Worker bindings. Test both directions of the API ↔ Runner binding cycle with traffic and Cron disabled before enabling the first synthetic operation. Document manual self-service steps and read back configuration. Unsupported entitlement, permissions, binding cycle or quota is a named qualification gate: narrow or defer the affected hosted scope; the local slice remains independent. No Cloudflare Support intervention is part of bootstrap, operation, recovery or cleanup.

During execution, bound synthetic load, preserve IDs, cutoff, receipts and reconciliation evidence, watch resource usage and stop on an unexplained mismatch. After execution, disable test traffic and Cron, reconcile outstanding work, retire only disposable identities, routes and state, and independently read back access denial and resource configuration. Preserve live services, run lineage, snapshots and retention obligations. Local deletion or empty logs cannot prove provider-side disposal; record unknown disposal separately. Roll back to the prior verified configuration and reconcile the same authoritative state before reopening.

| Transition | Producer → consumer and prerequisites | Evidence and retirement/handoff |
| --- | --- | --- |
| PoC → Prototype | Fixture/Flagship → Capture/Facts and Runner; isolated bootstrap and W-001–003 results precede managed contracts. | Receipts and deterministic aggregate; replace serving shortcuts after managed-path tests, retain gated tests. |
| Prototype → MVP | API/Catalog publication and scoped Facts → application and Runner; versioned policy, acknowledged exposure, fenced jobs and immutable snapshots established. | Local end-to-end and replay evidence; hosted credentials, authorization and provider readback require fresh qualification. Migrate only mapped state, otherwise start fresh. |
| MVP → Production | Authenticated pilot and report consumers → approved operators and production services; capacity, security, diagnostics and limits are qualified for the candidate. | Scoped workload and cleanup receipts; production naming, delivered alerts, recovery and retention are separate gates. Remove benchmark access, preserve pilot snapshots and live obligations. |
| Production → optional extension | Fixed A/B aggregate contract → independently qualified integration or generalized query consumer. | Parity and performance evidence, owner and versioned migration; fixed A/B remains independently usable. |

The live handoff records the exact deployed versions, owners and credential rotation, active run policy and deadlines, Flagship/Catalog reconciliation, Facts receipts, report jobs and snapshots, retention obligations, alerts, recovery point and reopen authority. Unknown owners or unproven permissions, disposal, recovery and capacity remain explicit release holds; evidence is never silently promoted across environments or versions.
