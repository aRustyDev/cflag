# Scoped diagnostics and alerts

The SDK keeps the experiment decision contract unchanged and can pass an `EvaluationEvidence` callback to `evaluate`. Evidence separates `revision_mismatch`, `variation_mismatch`, `unknown_variation`, `run_mismatch`, `window_mismatch`, and `schema_mismatch` from fallback categories such as `missing_identity`, `evaluation_error`, `ineligible`, and `outside_enrollment_window`. The fixture emits an `evaluation_diagnostic` event for the evaluation. It includes the scoped run and expected policy revision, an allowlisted observed variant, and an observed nonnegative integer revision when available. Unknown variants are reported as `unknown`; arbitrary Flagship payloads are never logged.

The diagnostic emitter constructs a fresh allowlisted record and catches synchronous sink errors and rejected asynchronous sink results. It does not accept or emit user IDs, pseudonymous subject keys, operation IDs, credentials, fact bodies, arbitrary exception messages, or raw Flagship values. A generated per-request correlation ID ties a fixture evaluation to its capture events; report events use the generated job ID and include the report policy revision. Workers Logs associates events with their invocation and active trace. Avoid putting identities, tokens, or facts in URLs or headers: platform invocation telemetry is separate from these custom event fields. Operators should inspect the actual configured sinks and exports, including platform-generated events, before approving a production release.

Capture emits `capture_failure` for actionable errors, `capture_held` for expected lifecycle and receipt-window holds, and `capture_lag` when elapsed capture time exceeds `CFLAG_CAPTURE_LAG_MS` (default 1,000 ms). Both the application and capture service may emit a failure for the same call; these are operational events, not exact fact counts. Report execution emits `report_completed`, `report_failed`, `report_dispatch_failed`, and `report_lag`, with run, policy revision and job ID. `report_lag` is emitted when a claimed job's age exceeds `CFLAG_REPORT_LAG_MS` (default 60,000 ms). A successful scheduled scan emits `report_scheduler_tick` so an external monitor can detect a missing scheduler. Lag thresholds are positive integer milliseconds configured at build time and should be adjusted to the measured environment; the staging pilot's single-event p99 was 297 ms and its measured 50-event p99 under reporting load was 472 ms.

Cloudflare Logs and traces may be sampled and delayed. They are operational diagnostics and alert inputs, not an exact assignment or outcome ledger. Analytics Engine, if enabled separately, is for trends only. Continue to use committed receipts and report snapshots for exact counts and lineage. Configure both Logs and Traces for deployed Workers, account for their retention and cost, and do not promise alerting if a telemetry sink or the scheduler itself is unavailable.

After a successful, synchronized capture, an active facts object emits a best-effort `fact_storage_sample` containing its scoped run, observation time, and total SQLite database size in bytes. It emits at most one sample per minute per object instance; a restart resets that interval. This is the size of the entire object database, not just its facts. Sampling does not read or wake idle objects and does not change the capture result if observation fails.

These samples are not a complete object inventory: idle objects have no fresh sample, and logs may be missing, sampled, dropped, or delayed. Treat a missing or stale observation as unknown, not zero. Size thresholds, alert routing, complete inventory, and a recovery controller are separate requirements and are not supplied by this event. A sample alone does not establish checkpoint freshness or demonstrate either recovery target.

## Staging monitor queries

The following query is scoped to the existing Woven staging Workers. A threshold monitor on `value >= 1` can alert on actionable capture failures, slow capture, report failure/dispatch failure, and report queue lag. Keep its current notification destinations and use the existing 15-minute execution interval; Cloudflare supplies the evaluation window in automatic time-range mode.

```sql
SELECT COUNT(*) AS value
FROM logs.workersLogs
WHERE accountTag = '4d90c2d31b480584f8f878d2f62848ab'
  AND scriptName IN ('cflag-staging-fixture', 'cflag-staging-api', 'cflag-staging-report')
  AND (attributes['alert'] = TRUE
    OR (scriptName = 'cflag-staging-fixture' AND attributes['event'] = 'capture_failure'))
```

The fixture clause preserves its existing failure alerts during a staged rollout. Once the fixture also emits the actionable `alert` field, remove that clause to avoid alerting on expected holds from older code.

A separate threshold monitor on `value = 0` with a 45-minute manual window can detect a missing successful scheduler heartbeat, allowing for the 15-minute Cron cadence. A heartbeat does not prove individual report correctness; use report job state and snapshots for that. Set the monitor only after the candidate Worker has emitted a heartbeat and check the chosen retention and sampling settings.

```sql
SELECT COUNT(*) AS value
FROM logs.workersLogs
WHERE accountTag = '4d90c2d31b480584f8f878d2f62848ab'
  AND timestamp >= NOW() - INTERVAL '45' MINUTE
  AND scriptName = 'cflag-staging-report'
  AND attributes['event'] = 'report_scheduler_tick'
```

The monitor interval and lookback bound detection latency; a 15-minute schedule is not an immediate alert. If Workers Logs or the notification system is down, log-based monitors may themselves lose evidence. Use an independent platform or external availability monitor for failures of the monitoring path.
