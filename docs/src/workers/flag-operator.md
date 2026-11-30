# Flag Operator

Owns the Flagship management credential and control-plane calls. It lists and reads managed apps and flags, validates variants and rule ordering, previews compiled changes, publishes a permitted revision, and compares the observed flag definition with the expected digest. Use app-scoped credentials where possible.

The [first slice](../../implementation-spec.md#flagship-publication-and-evaluation) places this role inside `cflag-api` and provisions a managed JSON flag per run. The [Experiment Controller](experiment-controller.md#publication-and-reconciliation) coordinates durable intent, fencing, and reconciliation. Application-side evaluation flows through the [Application Worker](application-worker.md).
