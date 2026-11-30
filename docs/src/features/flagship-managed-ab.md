# Flagship-managed A/B

An authenticated operator creates a run with a flag key, enrollment window, coverage, and one conversion event. Publishing reserves the flag, freezes the revision, and reconciles the live Flagship definition before the run can enroll users.

The application uses a stable targeting identity and native Flagship assignment. Coverage controls eligibility, and the enrolled population divides 50/50 between control and treatment. Missing identity, excluded users, and a returned policy that fails validation follow the baseline path. The operator can read publication state and the effective enrollment schedule through the run API.

See the [run API](../../implementation-spec.md#admin-api-and-run-contract), [publication and evaluation contract](../../implementation-spec.md#flagship-publication-and-evaluation), and [Experiment Controller](../workers/experiment-controller.md). Parity scope covers [F01–F04, F07, F08](../../parity/flags.md) and [E01, E03](../../parity/experiments.md) as defined by the spec.
