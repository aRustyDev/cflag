# Fulcrum · Worker observability

[Roadmap](phase-11-roadmap.md) · [Work and dependencies](phase-10-task-register.md) · [Signals and flows](phase-05-data-inventory.md) · [Operating boundaries](phase-05-permissions.md) · [Decisions](phase-12-adr-register.md) · [Worker scope](phase-04-worker-specs.md)

<a id="dec-obs-v1"></a>
## Decision and scope

W-001–W-003 establish operation baselines. Use W-011 for integration and W-015–W-017 for bounded pilot and capacity. Keep W-020 and W-023 as independent operational and release gates. Account for facts with acknowledged receipts, never sampled logs or Analytics Engine estimates.

OBS-v1 governs development acceptance. Existing authorization, audit, telemetry custody, rollback and release decisions still apply. Each matrix cell is a task for the owner of the linked work. Assign any open owner before dispatch. It inherits the operation test below, its source task dependencies, the stage checks and the cleanup rules. No cell records a completed test.

<a id="task-observe"></a>
## Worker and stage tasks

Read across a row for the dependent work. After the named operation works, run its check before refinement and attach the result to the stage exit. The linked work identifies the scope to exercise, including when the source task also owns the exit. The observation precedes sign-off and never waits on that sign-off.

**L** local Worker eligible for a local proof. **H** hosted Worker proof required. **E** embedded in the serving host, with a distinct operation and host evidence. **F** synthetic or oracle fixture only. **X** external companion with boundary evidence. **D** deferred, verify absence of the capability and grants. **C** conditional, verify disabled state or apply the full active checks. Use the source task to decide activation. Earlier hosted use always requires hosted proof, including fixtures deployed as Workers. An external or fixture designation never excuses an active serving Worker.

| Role | PoC | Prototype | MVP | Production |
| --- | --- | --- | --- | --- |
| [API and embedded publishing](observability.md#sig-api) | <a id="obs-api-poc"></a>L · [W-001](phase-10-task-register.md) | <a id="obs-api-prototype"></a>H · [W-004](phase-10-task-register.md) | <a id="obs-api-mvp"></a>H · [W-015](phase-10-task-register.md) | <a id="obs-api-production"></a>H · [W-023](phase-10-task-register.md) |
| [Capture in API](observability.md#sig-capture) | <a id="obs-capture-poc"></a>E · [W-003](phase-10-task-register.md) | <a id="obs-capture-prototype"></a>E · [W-006](phase-10-task-register.md) | <a id="obs-capture-mvp"></a>E · [W-016](phase-10-task-register.md) | <a id="obs-capture-production"></a>E · [W-020](phase-10-task-register.md) |
| [Catalog DO in API](observability.md#sig-catalog) | <a id="obs-catalog-poc"></a>E · [W-001](phase-10-task-register.md) | <a id="obs-catalog-prototype"></a>E · [W-008](phase-10-task-register.md) | <a id="obs-catalog-mvp"></a>E · [W-013](phase-10-task-register.md) | <a id="obs-catalog-production"></a>E · [W-021](phase-10-task-register.md) |
| [Facts DO in API](observability.md#sig-facts) | <a id="obs-facts-poc"></a>E · [W-003](phase-10-task-register.md) | <a id="obs-facts-prototype"></a>E · [W-009](phase-10-task-register.md) | <a id="obs-facts-mvp"></a>E · [W-014](phase-10-task-register.md) | <a id="obs-facts-production"></a>E · [W-021](phase-10-task-register.md) |
| [ReportRunner](observability.md#sig-runner) | <a id="obs-runner-poc"></a>L · [W-001](phase-10-task-register.md) | <a id="obs-runner-prototype"></a>H · [W-010](phase-10-task-register.md) | <a id="obs-runner-mvp"></a>H · [W-015](phase-10-task-register.md) | <a id="obs-runner-production"></a>H · [W-020](phase-10-task-register.md) |
| [Application and SDK](observability.md#sig-application) | <a id="obs-application-poc"></a>L · [W-002](phase-10-task-register.md) | <a id="obs-application-prototype"></a>H · [W-007](phase-10-task-register.md) | <a id="obs-application-mvp"></a>H · [W-012](phase-10-task-register.md) | <a id="obs-application-production"></a>H · [W-019](phase-10-task-register.md) |
| [FixtureOperations in fixture host](observability.md#sig-fixture) | <a id="obs-fixture-poc"></a>F · [W-003](phase-10-task-register.md) | <a id="obs-fixture-prototype"></a>F · [W-007](phase-10-task-register.md) | <a id="obs-fixture-mvp"></a>E · [W-015](phase-10-task-register.md) | <a id="obs-fixture-production"></a>E · [W-021](phase-10-task-register.md) |
| [Private Publisher alternative](observability.md#sig-publisher) | <a id="obs-publisher-poc"></a>D · [W-001](phase-10-task-register.md) | <a id="obs-publisher-prototype"></a>D · [W-005](phase-10-task-register.md) | <a id="obs-publisher-mvp"></a>C · [P-PUB](phase-10-task-register.md) | <a id="obs-publisher-production"></a>C · [P-PUB](phase-10-task-register.md) |
| [Query, DQC, Bandit and stream alternatives](observability.md#sig-query) | <a id="obs-query-poc"></a>D · [W-001](phase-10-task-register.md) | <a id="obs-query-prototype"></a>D · [W-011](phase-10-task-register.md) | <a id="obs-query-mvp"></a>D · [W-016](phase-10-task-register.md) | <a id="obs-query-production"></a>C · [W-024](phase-10-task-register.md) |
| [Optional Deja integration](observability.md#sig-deja) | <a id="obs-deja-poc"></a>D · [W-001](phase-10-task-register.md) | <a id="obs-deja-prototype"></a>D · [W-011](phase-10-task-register.md) | <a id="obs-deja-mvp"></a>D · [W-015](phase-10-task-register.md) | <a id="obs-deja-production"></a>C · [P-DEJA](phase-10-task-register.md) |
| [Optional Rust/Wasm kernel](observability.md#sig-kernel) | <a id="obs-kernel-poc"></a>D · [W-001](phase-10-task-register.md) | <a id="obs-kernel-prototype"></a>D · [W-011](phase-10-task-register.md) | <a id="obs-kernel-mvp"></a>D · [W-016](phase-10-task-register.md) | <a id="obs-kernel-production"></a>C · [P-WASM](phase-10-task-register.md) |

## Operation checks

For each active role, trace the normal path below to its owner-confirmed outcome. Inject the listed fault, remove it and repeat. Compare counters and timings for all three runs and explain every missing hop. For a disabled capability, use its source task to verify the activation prerequisite remains unmet, the route or trigger is closed and an attempted operation has no effect. For a fixture, record only the simulated scope.

| Role | Trace boundary | Fault and recovery check | Additional measurements |
| --- | --- | --- | --- |
| <a id="sig-api"></a>API and embedded publishing | operator command → publication readback | Interrupt publication and resume without issuing two revisions | mismatches, publish latency |
| <a id="sig-capture"></a>Capture in API | producer binding → Facts | Replay an acknowledged exposure and verify one fact | duplicate rate, ingest latency |
| <a id="sig-catalog"></a>Catalog DO in API | claim → snapshot → report | Lose a lease and verify the old report cannot win | claim conflicts, report lag |
| <a id="sig-facts"></a>Facts DO in API | event → deduplication → watermark | Retry a committed batch after reply loss and reconcile aggregate totals | accepted facts, replay count |
| <a id="sig-runner"></a>ReportRunner | Cron → claim → finalization | Expire a running lease and verify a single terminal report | overdue jobs, duration |
| <a id="sig-application"></a>Application and SDK | assignment → application effect → capture | Break capture and verify safe default and retry without double counting | fallback rate, assignment time |
| <a id="sig-fixture"></a>FixtureOperations in fixture host | reservation → effect receipt | Repeat a synthetic request and verify one fixture effect or disabled access | duplicate effects, active grants |
| <a id="sig-publisher"></a>Private Publisher alternative | claim → scoped management call | Reject a foreign definition and verify the approved revision | denied changes, mismatch count |
| <a id="sig-query"></a>Query, DQC, Bandit and stream alternatives | query request → bounded aggregate | Remove scope and confirm no raw row export | row scans, denied requests |
| <a id="sig-deja"></a>Optional Deja integration | presentation → capture receipt | Disable capture and keep publication available | fallback count, receipt lag |
| <a id="sig-kernel"></a>Optional Rust/Wasm kernel | Catalog → kernel invocation | Trap on synthetic input and compare the safe fallback with the TypeScript oracle | traps, cold invocation time |

<a id="gate-observed"></a>
## OBS-v1 · Evidence before refinement

Apply **Working → Observed → Refined → Assured → Secured → Fine-tuned → Extended** to each feature increment, starting with the first functional Worker. Preserve minimum authorization and safe effects from the start. The operation owner can hand off partial work. Hold only the affected slice before refinement until an independent reviewer accepts its evidence. Continue unrelated work, containment, cleanup and repairs. A plan, configuration, CI pass or sampled trace alone earns no runtime credit.

### Acceptance by stage

| Stage | Required work and evidence, cumulative |
| --- | --- |
| PoC | Run a synthetic success, controlled failure and recovery through the real entrypoint or designated fixture. Inspect structured logs, the invocation trace and the role-specific counters or timings. Check redaction on both automatic and application capture. Record the local baseline, query procedure, runtime limits and gaps. |
| Prototype | Reproduce the operation across active boundaries, including retry, denial and duplicate handling where applicable. Verify the expected joins, durable effects and recovery. Require an isolated Cloudflare witness for every serving Worker, including hosts of embedded roles, before exit. Record queries, version, configuration, resource baseline, sampling, cost and missing spans. |
| MVP | Run the approved workload. Verify scoped dashboards, thresholds and alert delivery to the responsible operator, then recovery and clearing. Exercise telemetry loss and readiness pause with heartbeat still visible, restore the dependency and verify admission resumes. Approve retention, access, sampling and spend limits. |
| Production | Agree SLO population, numerator, denominator, window, missing-data treatment and error budget with the owner. Rehearse an incident, sink outage, canary stop and compatible rollback. Verify continuous collection, release comparisons, detection of missing signals, cost controls, retention and disposal. |

**First hosted use takes precedence.** Before the first deployed exercise, configure [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) and [Traces](https://developers.cloudflare.com/workers/observability/traces/) explicitly in the effective environment. During that exercise read both back and query [Workers Metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) for the same script, version where available, environment and UTC interval. If a stage originally used local fixtures only, add a small authorized synthetic deployment after local correctness and before Prototype exit. Reuse the earliest safe bootstrap prerequisites without pulling forward pilot admission, live integrations or load tests. Missing authority or isolation leaves the hosted gate open.

### What to inspect

- **Logs.** Use allowlisted operation, role, environment, release, bounded outcome and reason, duration and a protected opaque correlation reference. Filter first by release and time, then by operation and outcome. Inspect a success and denial or fault and compare to the owning receipt. Scan automatic invocation records, exception fields, spans and exports with synthetic sentinels. Exclude credentials, raw identities, bearer material, URLs, query strings, bodies, private data and unfiltered errors. Disable unsafe capture before exercising the path.
- **Traces.** Start at ingress or the trigger. Inspect the binding, Durable Object, storage or provider call and terminal outcome. Record enqueue, receive, claim, durable commit, retry and acknowledgment separately where used. Link Queue and Workflow attempts by safe operation reference and attempt number across split traces. Verify both ends of shared paths against their own builds. Preserve ordering and duplicate suppression with independent receipts.
- **Metrics.** Report invocation and logical completion counts separately, errors by class, latency distribution in ms, CPU and memory scope, retries, dependency failures, heartbeat freshness, readiness reason and backlog age in seconds when relevant. Group by bounded role, operation and result, never raw IDs. Compare an idle baseline, injected fault and recovery. Missing data is unknown. Exact counts and product audit require durable records independent of sampled telemetry.
- **Local and Wasm.** Use [Local Explorer](https://developers.cloudflare.com/workers/local-development/local-explorer/) where supported, or capture equivalent local spans, structured events and test counters. Mark local CPU and memory proxies explicitly. For Rust/Wasm isolate module load, initialization, invocation, trap, host call and dependency time. Compare cold and warm requests. Record linear memory separately from whole-isolate evidence and state unavailable measurements. Keep existing runtime qualification gates.

### Access, exceptions and cleanup

1. **Before** the test, identify the candidate, scope, task, owner and independent reviewer. Inventory all bindings, telemetry readers, destinations, retention, sampling, cost ceiling, restoration steps and temporary resources. Prefer pinned OpenTofu/Terraform with scoped self-service CLI or dashboard steps. Use an environment-scoped reader distinct from the deployment identity. Demonstrate permitted lookup and denial outside scope. No dependency on Cloudflare Support or tickets.
2. **During** the test, use full trace sampling only for bounded, approved synthetic traffic where safe. Preserve stricter project restrictions and separately approved production rates. Stop on disclosure, scope drift, exceeded limits or uncertain effects. Quarantine and reconcile outstanding work before retrying. Keep the service safe when the sink is unavailable.
3. **After** the test, restore sampling and permissions, drain or fence remaining work, retire temporary resources, verify deletion or record approved retention with a custodian and deadline. Preserve only redacted evidence and reproducible query instructions. Recheck the baseline and revoked access.
4. **Restricted signals** require a security rationale, owner, independently approved substitute, positive and negative tests, linked result and review trigger. Use caller spans, safe counters or an independent probe when capture is prohibited. Never turn on a forbidden signal to satisfy this gate. Unavailable signals without approved substitutes remain open.
5. **Handoff** the tested commit, config identity, actual environment, window, role, operation, three signal verdicts, success, failure, recovery, correlation and redaction results, stage checks, gaps, cleanup and evidence links. Recheck changed code, bindings, runtime, instrumentation and affected callers or consumers. Carry forward unaffected evidence only with a linked review of impact and matching scope. No previous pass automatically qualifies another consumer or environment.
