# Collection

The private Capture entrypoint on `cflag-api` scopes writes by configured producer and project/environment. It validates versioned events and routes them to the initialized fact DO. Batches are acknowledged after durable commit and expose inserted, duplicate, or rejected outcomes. Trusted colocated callers can use the owner interfaces where authorized. An external HTTP ingestion endpoint is an optional adapter.

See the [Workers SDK and event semantics](../capabilities/collection.md), [data flows](../data/contracts/flows.md#publication-and-ingestion), and the [v1 batch and deduplication contract](../../implementation-spec.md#fact-storage-and-collection).
