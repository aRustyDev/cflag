# Fulcrum backward stage draft

Status: phase-seven working draft for independent review, not a reconciled roadmap. Baseline `9182130729f1eb2fe4f7163d9d60c9c336f41c17f575c028a16513edc80023a4`; derive backward from [Worker specifications](phase-04-worker-specs.md), [data](phase-05-data-inventory.md), [permissions](phase-05-permissions.md), [runtime analysis](phase-06-runtime-analysis.md), [implementation spec](../implementation-spec.md) and the preserved uncommitted `wave1/fulcrum/draft-plan/docs/github-issues.json` (schema v2, W-001–W-024, original bodies and direct blockers). The snapshot is planning evidence, not live issue status or proof of completed work. [Historical staging evidence](../staging-evidence.md) applies only to candidate `7bb39af` and its stated synthetic configuration and workload; [pilot retention and cleanup](../staging-pilot.md) are proposed, not executed. This draft does not change the canonical target or prescribe the independent forward analysis.

## Backward dependency chain

The original direct blocker graph is preserved, including parallel branches. Arrows read “requires”; added evidence handoffs do not replace blockers:

| Stage | Original work and direct blockers |
|---|---|
| Production | W-018 ← W-017; W-019 ← W-005, W-018; W-020 ← W-017, W-019; W-021 ← W-017, W-019; W-022 ← W-017, W-021; W-023 ← W-018, W-019, W-020, W-021, W-022; W-024 ← W-016, W-023. |
| MVP | W-012 ← W-004, W-006, W-010; W-013 ← W-009; W-014 ← W-006, W-010, W-013; W-015 ← W-011, W-012, W-013, W-014; W-016 ← W-015; W-017 ← W-015, W-016. |
| Prototype | W-004 ← W-001; W-005 ← W-002, W-004, W-006; W-006 ← W-003, W-004; W-007 ← W-002, W-005, W-006; W-008 ← W-004, W-005; W-009 ← W-006; W-010 ← W-008, W-009; W-011 ← W-007, W-010. |
| PoC | W-001 has no blocker; W-002 and W-003 each depend independently on W-001. |

F-001–F-008, C-001–C-010 and W IDs retain their original meanings. Working source exists at the baseline; delivery obligations below are verification and implementation gates, not a claim that this code or a historical run satisfies acceptance. Native Flagship remains assignment authority. Deja, a private Publisher split and Rust/Wasm are conditional and are not prerequisites for this fixed A/B slice. GrowthBook exact wire, SDK and assignment/hash parity require separate qualification.

## Production → MVP obligations

W-023 release consumes W-018–W-022 and must identify approved artifact/revision, scoped configuration, measured operating envelope, ownership, hold criteria and prior-version rollback. W-024 is a separately warranted feasibility study after W-016 and the first supported release, not a production prerequisite.

- **W-018:** qualify scoped operator and runtime grants, credential lifecycle, authorization and auditable control; deny adjacent apps/runs and stale or revoked principals. Provider permission coverage and owners remain open.
- **W-019:** demonstrate acknowledged pause stops *new* enrollment despite Flagship propagation. Define and test an explicit admission gate and drain, or another measured mechanism; management write/readback alone does not establish pause. Preserve eligible in-flight work under its original revision and window, prevent terminal stop reopening, reject stale writes and retain historical reports. Rollback reconciles the observed provider policy before admitting traffic. This gate is not currently claimed implemented.
- **W-020:** establish actual alert thresholds, delivery destination, redaction and sink-failure behavior for variation mismatch, capture and report failures; historical staging notification does not prove the complete alert path.
- **W-021:** hold admission and reconcile provider policy, Catalog intent/jobs, Facts acknowledgements, FixtureOperations reservations/effects, pinned report inputs, snapshots and replay before reopening. Per-DO 30-day PITR is not a cross-object consistency or post-backup acknowledgement guarantee; stronger loss promises require independent durable payload/receipt evidence and tested recovery. Verify adjacent runs and original revision/window.
- **W-022:** demonstrate retention with mixed-age data, active runs, pending receipts and report jobs, adjacent-run isolation and explicit deletion/readback; preserve required replay and attribution windows. Provider PITR expiry and physical disposal remain separate unknowns.

MVP must hand production a scoped pilot artifact, six-operation administration evidence, independent inference/finalization results, workload envelope and diagnostic/retention procedure, with unresolved owner and permission gaps visible. A historical candidate cannot supply current-release proof.

## MVP → Prototype obligations

W-015 consumes W-011–W-014. Its authenticated staging test covers six real admin HTTP shapes: create run, read run, publish, submit report, read job and read latest. Exercise distinct staging project/environment, actual native decisions for both arms, scoped producer receipts and exact replay, denial and report results. W-013 independently validates binary inference, numerical and suppression boundaries; W-014 separately demonstrates finalization after grace, new-fact rejection and retained duplicate acknowledgment. W-016 consumes W-015 and runs an isolated, scoped workload up to 100,000 acknowledged facts with recorded configuration and counts; `7bb39af` is historical evidence, not this qualification. W-017 consumes W-015 and W-016 and records measured limits, diagnostics, retention and proposed cleanup.

Prototype supplies runnable local workflow W-011 and preserves identity, policy, receipt, job and snapshot contracts. MVP must not infer permission isolation or production readiness merely from local private binding behavior. Define an operator and owner, selected revision/configuration/environment, duration, bound, stop conditions, data and secret inventory, evidence and cleanup for every hosted run.

## Prototype → PoC obligations

W-004 implements scoped Catalog drafts/read/idempotency. W-006 follows W-003 and W-004 and supplies initialized Facts contracts, scoped producer validation, atomic receipts and retry gates before W-005 publication. W-005 consumes W-002/W-004/W-006: claim immutable intent, initialize Facts, mark under token, reconcile Flagship read/create/readback, then fence settlement; a provider effect can outlive a lease. W-007 integrates SDK and fixture operation/effect state with stable identity, original occurrence time and acknowledged exposure; prove retry does not repeat effects, cross-run denial and stale-policy fallback. W-009 can proceed from W-006 in parallel with W-008 after its own prerequisites. W-008 establishes manual/Cron job submission and lease recovery; W-010 consumes W-008/W-009 to settle Catalog-owned snapshots and latest reads. W-011 consumes W-007/W-010 to prove the complete local operation.

Handoff evidence must show fixed run windows and revisions, exact/changed duplicate behavior, ambiguous provider write and readback, Catalog lookup for managed capture, per-run Facts and FixtureOperations scope, pinned phase/cutoff/watermark, identical manual/Cron inputs, expired lease and stale completion rejection, and previous snapshot readability after failed refresh. Current Runner obtains a missing watermark, persists it under token and stops on rejection before aggregation. Scope all test outputs to revision and environment; isolate fixture-only paths and keep their cleanup explicit.

## PoC serving slice and evidence

W-001 creates three actual local Workers: API hosting Catalog/Facts and private Capture, private ReportRunner with its scheduled handler, and application fixture with its own FixtureOperations DO. Use pinned tooling, named bindings and an isolated disposable `CFLAG_STATE_DIR`; invoke the scheduled handler and verify empty Flagship state yields baseline and private entries lack public routes. W-002 and W-003 may proceed independently once W-001 is established.

W-002 exercises the real local native Flagship binding for full, partial and unseeded coverage, stable fixed subjects, policy revision/window and fallback for missing identity, stale or invalid values. The issue text says non-`SPLIT` results fall back; the 100% treatment path may legitimately return `TARGETING_MATCH` under the actual cumulative policy. Preserve this specific exception and its source-wording tension for reconciliation; do not silently weaken or rewrite original acceptance. W-003 verifies awaited atomic SQLite admission, stable operation and event identities, lost reply replay and changed-body conflict with batch rollback. Preserve observable run configuration and test results rather than assuming these checks were run in this design pass.

## Component and stage handoffs

| Role | PoC → Prototype | Prototype → MVP | MVP → Production |
|---|---|---|---|
| API / embedded publication | Local gateway and fixture paths → authenticated draft, claim and fixed provider intent. | Six real HTTP shapes and scoped actors; publish reconciliation. | Admission/pause controls, audit, credential rotation and rollback evidence. |
| Capture / Facts | Local fixture admission and atomic replay → managed Catalog lookup and initialized per-run ledger. | Per-producer authorization, final gate, bounded workload. | Retention and independent acknowledgement recovery, adjacent-run isolation. |
| Catalog | Local state / fixture helpers → scoped drafts, claims, report state and snapshots. | Scoped auth, inference and finalization. | Pause/stop, audit and coordinated multi-object recovery; shared state cannot be restored indiscriminately. |
| Runner | Private binding and locally invoked schedule → manual/Cron durable jobs with pinned inputs. | Hosted lost kick, lease/finalization and job budget. | Drain, rollback and restore outstanding jobs and prior snapshots. |
| Application/SDK and FixtureOperations | Native flag and local synthetic effects → managed stable reservations, receipts, effect/skip markers. | Both arms, stable retry and scoped staging identity. | Preserve effect/replay state on restore and during retention; Deja contract remains separate. |
| Conditional Publisher | Embedded API implementation serves all stages until separately qualified. | Scoped credential and private-binding experiment only if justified. | Split only after readback/fencing, app scope, migration and rollback qualification. |
| Deferred Query/DQC/Bandit, Queue/Workflow/K2/Basin, Rust/Wasm and Deja | No serving component or required dependency. | Feasibility only with separately accepted contract and evidence. | W-024 may assess shared query after release; other roles stay conditional. |

## Stage bootstrap, stop and temporary retirement

Each stage has an **open named operator/owner** until assigned; record source revision, artifact/tool versions, environment, configuration, resource and data inventory, secret owner, retention, execution budget, stop conditions, and before/after evidence. A failed authorization, identity mismatch, uncontrolled workload, unresolved receipt or unsafe restore stops admission and triggers reconciliation. Separate the provisioner from runtime roles.

| Stage | Fresh bootstrap and bounded verification | Temporary assets and retirement receipt |
|---|---|---|
| PoC | Pinned local tooling, isolated disposable `CFLAG_STATE_DIR`, empty local stores and fixture bindings. Configure local synthetic identities, run W-001 schedule/smoke, W-002 native checks and W-003 replay. | Local test JWT keys, fault routes and fixture confirmations have an owner and local-only gate. When managed replacement is verified, stop processes, reconcile and remove disposable state and keys, verify private/test hooks are unavailable in hosted configuration; retain test code for local verification. |
| Prototype | Fresh isolated local state and distinct config; initialize managed Catalog/Facts and fixture state, exercise publish, SDK, reports and failures under bounded synthetic data. | Keep old fixture helpers only while their replacement serves the same operation; validate managed equivalence and replay, then retire any temporary route/binding/state and prove denial/readback, preserving evidence and adjacent state. |
| MVP | Eligible isolated account/environment, scoped Flagship app and credential, Access identity, namespaces for API/Catalog/Facts and FixtureOperations, private Runner and independent state. Coordinate cyclic API↔Runner bindings with admission/Cron disabled; verify both directions before enabling. Run scoped W-015–W-017 with bounded load and explicit stop conditions. | Single-run benchmark actor, binding and route are temporary; stop traffic, drain, reconcile receipts and reports, remove/revoke them, verify diagnostic/capture routes 404 or deny as applicable and adjacent snapshots unchanged. Seven-day pilot retention is proposed, not an executed cleanup receipt. |
| Production | Fresh self-service account/tier and isolated namespace bootstrap, scoped runtime secrets/actors and verified bindings, supported state and tested prior-version rollback. Admit only after W-023 evidence and limits are approved. | Stop and drain admission/schedules, reconcile flags, outstanding facts/effects/jobs and snapshots, preserve approved evidence, revoke credentials and remove scoped resources in dependency order; verify adjacent runs. Never delete the last valid recovery copy before reconciliation. Provider disposal and PITR expiry remain unproven. |

Use documented self-service IaC/API/dashboard operations where supported; Cloudflare Support tickets, quota exceptions and manual vendor intervention are not prerequisites. If Flagship Beta eligibility, permissions, cyclic deployment or recovery cannot be established independently, hold or narrow hosted capability and keep the local slice independent. Record unresolved entitlement, recovery owner and proof rather than inferring support. A fresh independent review must assess this candidate before phase seven advances; phase eight must use its own common baseline and source evidence, excluding this backward draft until reconciliation.
