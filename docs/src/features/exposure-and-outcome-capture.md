# Exposure and outcome capture

The application SDK records enrollment just before entering the selected experience and records the outcome separately after the qualifying action succeeds. Both events use the same run, policy revision, and pseudonymous subject. The application keeps a stable operation ID and occurrence time across retries.

Capture uses binding-supplied producer identity and an allowlist, then checks the confirmed and initialized managed run in Catalog before writing to Facts. Only the benchmark producer has a configured single-run restriction; general per-producer run/tenant authorization remains a qualification gate. An identical retry returns duplicate success. Reusing an event ID for changed content rejects the batch. Repeat exposure and crossover evidence remain available for attribution and diagnostics.

See the [SDK capability](../capabilities/collection.md), [capture contract](../../implementation-spec.md#fact-storage-and-collection), and [collection Worker role](../workers/collection.md). Parity scope covers [D01, D02, D04](../../parity/data.md) and [I01](../../parity/sdk-and-agents.md) as defined by the spec.
