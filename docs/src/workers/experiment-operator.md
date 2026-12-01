# Experiment Operator

Owns experiment definitions, scope and lifecycle actions, and the analysis plan. The operator handles draft creation, reads, list and update, validation, approval submission, start, pause, resume, stop, rollback, and analysis requests as those capabilities enter scope. It runs inside the control Worker with access to the project/environment catalog.

The [first slice](../../implementation-spec.md#admin-api-and-run-contract) covers creating a draft, publishing it, reading run state, and requesting a report. Store idempotency results and actor-attributed audit entries with the applicable catalog transitions. Delegate publication coordination to the [Experiment Controller](experiment-controller.md) and dispatch persisted jobs to the [Query Runner](query-runner.md).

See the [experiment API and configuration](../capabilities/experiments-steering.md#experiments-api).
