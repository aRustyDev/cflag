# Experiment Controller

Owns coordination across flags, prerequisites, holdouts, namespaces, rollout schedules, and the active assignment policy. It records desired and observed publication state in the catalog DO and provides policy for sticky assignments or composed experiences when those features are in scope. The first slice colocates the controller and operators in `cflag-api`.

## Publication and reconciliation

1. Write an immutable proposed policy and a publish intent to the catalog in one transaction. The intent captures revision, expected prior revision, target app and flag keys, compiled digest, actor, and idempotency key.
2. The Flag Operator fetches observed control-plane state, validates drift, and applies the computed changes. Preserve unmanaged configuration or put exclusively managed flags in their own app. The coordinator serializes cflag publications per target and records observed digest after a read-back.
3. Persist the outcome with per-flag results and mark partially published revisions for reconciliation. A retry compares observed state before writing again. Rollback republishes a previously approved desired state as a new revision.
4. The application logs the policy actually evaluated. For coordinated flags let a shared gate or versioned policy define the experiment boundary in the application. Status distinguishes accepted by the management API from observed on an application request.

The DO catalog transaction and the Flagship API write have separate commit boundaries. An intent plus reconciliation handles failures between them. Use a temporary maintenance window or one managed versioned policy for changes that must be observed together by an application. [Flagship apps and flags API](https://developers.cloudflare.com/api/resources/flagship/) · [Flag propagation](https://developers.cloudflare.com/flagship/concepts/#flag-propagation)

See the [Flag Operator](flag-operator.md) for the management boundary and the [traffic steering capability](../capabilities/experiments-steering.md#how-experiments-steer-traffic) for additional policies.
