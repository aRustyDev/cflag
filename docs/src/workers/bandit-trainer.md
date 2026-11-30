# Bandit Trainer and reward processing

Collection logs action context, policy version, the selected arm and its probability, and the reward linkage. The trainer attributes rewards at a defined cutoff and uses those inputs to train a candidate policy. It stores proposed weights and diagnostics, then submits the policy for review and publication by the [Experiment Controller](experiment-controller.md).

Start as a job kind on the private [Query Runner Worker](query-runner.md). Move training to a separate Worker or Container when resource or deployment isolation warrants it. The controller owns approval, reconciliation, and rollback. See [statistical input requirements](../capabilities/analytics-statistics.md#statistical-capability-and-data-requirements) and [traffic steering](../capabilities/experiments-steering.md#how-experiments-steer-traffic).
