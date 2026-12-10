# Initial architecture and seam inventory

Status: phase 3 revised working design, 2026-12-09. The repository is cflag; Fulcrum is the project name used for this design. This document maps the current implementation and a proposed independently usable slice. It does not authorize deployment or assert that proposed integrations are implemented. The baseline is `24649736eb4b42bebe15023d1fbe14e6b4f38fd8692cb07c89fdf948298b2694` as recorded in the phase plan. [Implementation spec](../implementation-spec.md) remains the first-slice contract; [README](../../README.md) describes local verification. The [parity inventory](../parity/README.md) compares GrowthBook OSS 5.2.1 at `13c592c9419c873e2f1a9fa8ef5b1b9dd8c1ffdf`; it is comparison evidence, not a claim of wire, SDK, assignment, or broad product parity.

## Evidence and scope

| Evidence | Scope and limit |
|---|---|
| [Source](../../workers/api/index.ts), [facts](../../workers/api/facts.ts), [report](../../workers/report/index.ts), [SDK](../../packages/sdk/index.ts), and [fixture](../../workers/fixture/managed.ts) | Present code at the baseline; code presence alone is not hosted qualification. The README lists local synthetic smoke checks, not a fresh execution result for this document. |
| [Hosted staging evidence](../staging-evidence.md) | Synthetic Woven `cflag/staging` candidate `7bb39af`, its stated versions, configuration, dates and workload only. Native evaluation, receipts, reports and one 100,000-fact workload were observed; these do not prove production capacity or current-baseline behavior. |
| [Staging pilot](../staging-pilot.md) | Seven-day pilot retention and manual cleanup are proposed procedures; the retained runs' cleanup had not been executed. |
| Phase-one plan and preserved draft-plan snapshot | The planning snapshot is uncommitted evidence, not a reviewed decision. Its stable feature IDs F-001–F-008 and capability IDs C-001–C-010 are retained below; existing parity IDs remain in the linked implementation spec and parity inventory. |

## Serving composition and authority

```mermaid
flowchart LR
  O[Scoped operator] -->|Access JWT and idempotency key| API[API Worker]
  API --> CAT[ExperimentCatalog DO]
  API -->|publish and read back| FS[Flagship management API]
  FS -->|policy propagation| APP[Application Worker and SDK]
  APP -->|native evaluation| FLAG[Flagship binding]
  APP -->|private producer binding| CAP[Capture entrypoint]
  CAP -->|confirmed run lookup| CAT
  CAP --> FACT[ExperimentFacts DO per run]
  API -->|durable job and private kick| JOB[ReportRunner Worker]
  CRON[Cron] --> JOB
  JOB -->|pinned aggregate| FACT
  JOB -->|aggregate and fenced completion| CAT
  API -->|latest completed snapshot| O
```

The API Worker hosts the catalog and facts DO classes and private capture entrypoint; the separate private report Worker runs jobs. The application and SDK are integration roles, not a replacement assignment service. Native Flagship is the **sole assignment authority**; Catalog owns run configuration, immutable publication intent and observed confirmation, not assignment. The application owns stable scoped subject derivation and the business action and actual outcome. ExperimentFacts is the **sole accepted-fact, deduplication and receipt authority**. Facts computes the aggregate; ReportRunner obtains and submits it; Catalog computes and atomically commits the snapshot, job state and latest pointer, and is the **sole job and report lineage/settlement authority**. Flagship owns its live flag definition, while Catalog is the single intended manager of run-managed flags; provisioning must not introduce a competing flag writer. See [publication and report contracts](../implementation-spec.md).

## Initial seam inventory

| Operation and ID | Caller → owner, state and boundary | Failure / unresolved question |
|---|---|---|
| Configure and publish (F-002, C-003, C-007; F07, F08, E01, P07) | Authorized operator → API → scoped Catalog; Access assertion verified at HTTP edge, actor/action/body idempotency and audit in Catalog. Catalog initializes facts and writes a managed flag through Flagship management API; readback confirms digest. | Same-key changed body conflicts; transient failure retries intent. Lost response requires live readback; divergent definition conflicts. A lease and fencing token prevent a stale publisher confirming. Account, credential ownership, permission scope and provider limits require qualification. |
| Assign and act (F-001, C-002; F01, F03, F04) | Application → native Flagship binding; app derives HMAC-SHA-256 subject from project, environment and stable user ID, validates returned run, revision, window and arm, and owns the resulting business behavior. | Missing identity, exclusion, stale, invalid or unavailable evaluation uses baseline and counts reason. Propagation and Beta availability are qualification gates. Who owns subject lifecycle and key rotation across applications remains open. |
| Capture exposure and conversion (F-003, C-004, C-007; D01, D02, I01) | Trusted app producer → private Capture binding → synchronous confirmed-run lookup in Catalog → scoped Facts DO. Producer comes from trusted binding configuration; unknown scope/run is rejected. Current allowlisting alone is not per-producer run/tenant authorization. Accepted batches are atomic, bounded to 50 events/64 KiB and committed before receipts. | `(producerId,eventId)` plus canonical payload digest gives identical retry receipt; changed payload conflicts and rolls back the batch. Reuse operation ID, decision and occurrence time on lost reply; a lost acknowledgement can mean a committed fact. New facts close at the final receipt gate, while exact duplicates remain acknowledgeable during retained history. Retention and durable retry ownership must be agreed per producer. |
| Submit, calculate and read (F-004, F-005, C-005, C-006; E02, S01, S11–S13, S24) | Operator → API → Catalog job; Cron and manual request use same private runner. Catalog pins phase, cutoff and fact watermark, grants a fenced lease, and atomically settles immutable snapshot and latest pointer. Facts returns versioned aggregates; runner submits them without exporting subject rows; Catalog computes statistics and commits the snapshot. | Duplicate dispatch and expired lease are safe only under the current token. Retry reuses pinned inputs; failed refresh leaves the previous complete snapshot readable. Interim results are descriptive; final inference is suppressed when maturity, launch, SRM or crossover checks fail. Capacity and job budgets need workload-specific evidence. |
| Operate, retire and recover (F-006, F-007, C-008, C-009; P18, P19) | Operator owns admission, diagnostics, reconciliation, retention and scoped teardown across app, Catalog, Facts and Flagship. Receipt counts are authoritative; sampled logs are diagnostics. | Stop enrollment, drain jobs and reconcile unresolved capture and publication before deletion. Application readback is not proof of point-in-time recovery or provider-side disposal. Coordinated restore, deletion guarantees, and owners remain qualification gates. |
| Extend analysis (F-008, C-010; D08, D10, D11, D16) | Future query adapter consumes equivalent versioned aggregates and preserves identity grain, lineage and cutoffs. | Shared history, multiple metrics, migration and broader parity remain deferred, with no present equivalence claim. |

See the [revised decomposition and alternatives](phase-03-decomposition.md) for proposed boundaries, bindings, roles, migration and qualifications.

## Minimum independent slice

An operator creates and publishes one fixed synthetic run with control, treatment and excluded baseline, then reads back the confirmed policy. A fixture uses a stable synthetic subject to evaluate native Flagship, performs a benign action, records an acknowledged exposure before variant behavior and records a binary conversion only after its actual successful action. The same event and decision are replayed after a lost response. Manual and scheduled report jobs with identical policy, phase, cutoff and watermark produce reproducible counts and quality checks. This slice requires scoped configuration, bindings, a signing key, Flagship availability, catalog and fact storage, and report scheduling; it does not require Deja. [Implementation acceptance](../implementation-spec.md#delivery-phases-and-acceptance) preserves the narrower requirements and IDs.

The current fixture measures **server-side acknowledged enrollment immediately before entering variant behavior**, not proof that a browser rendered or a person saw it. Business success and outcome delivery are separate; retrying delivery must not repeat a non-idempotent business action. Exposure and conversion IDs and occurrence times must remain stable across retries. If a capture response is lost, reconcile by replaying the exact fact and checking its receipt, not by interpreting a timeout as absence.

## Trust and provisional Deja boundary

Admin JWT signatures, issuer, audience and configured scoped actor are verified at the API edge; management credentials stay server-side. Producer identity comes from a private binding and allowlist, not event payloads. HMAC-derived subject keys are pseudonymous rather than anonymous; raw identities, secrets and event bodies should stay out of shared logs. A trusted application context must retain or verify exposure references; the current SDK's HMAC is subject derivation, **not an event signature**. Cross-service signed envelopes, issuer/audience, key rotation, replay window, authorization, tenant mapping and revocation are undecided and must be specified and tested before an untrusted or independently deployed producer is admitted.

The Deja contract is **provisional**. Its board must remain usable independently when experiments or capture are unavailable. The present Fulcrum fixture waits for durable exposure capture and returns a retryable failure when an eligible exposure cannot be acknowledged; Deja's intended asynchronous capture and independent board behavior do not yet satisfy that contract. A joint decision must define whether and when the board renders, which server action constitutes exposure, whether observed rendering is a separate signal, durable outbox and retry ownership, exact payload and stable identity, lost-reply reconciliation, fallback, and the meaning of a missing receipt. Until then neither interface nor delivery guarantee is accepted; no integration or tenant owner is assumed.

## Bootstrap, teardown and independence

A fresh operator supplies an isolated account/environment, initial authorized Access identity, scoped runtime bindings, subject secret and Flagship management credential; provisions the app and namespaces, deploys API and report and a synthetic fixture, configures Access and Cron, then verifies publication readback, evaluation, receipt replay and report status. Local bootstrap and isolated state are described in the [README](../../README.md); hosted setup and prerequisites are in the [pilot](../staging-pilot.md). These steps are design requirements, not an assertion that fresh-account bootstrap has been exercised. Prefer self-service Terraform resources for supported application infrastructure; verify provider coverage and exact permissions before relying on them, and let Catalog alone manage run flags. Flagship Beta availability, account eligibility, quotas, resource scopes and any manual provider intervention remain explicit gates. A local independently usable slice is available without Cloudflare credentials; hosted support independence is not yet proven.

For retirement, stop admission and scheduling, drain active requests and report leases, resolve pending jobs and uncertain publish/capture receipts, preserve required redacted evidence, remove owned run data, managed flags, bindings and credentials in dependency order, and read back scope and adjacent-run isolation. The [pilot procedure](../staging-pilot.md#retention-and-manual-cleanup) is a scoped, unexecuted manual proposal. Confirm expiry, rotation, revocation and disposal separately; application deletion readback cannot establish PITR expiry or physical provider disposal. Recovery of catalog, facts and snapshots must preserve a consistent boundary, with primary-loss recovery and provider-side guarantees still open.
