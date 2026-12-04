# Staging pilot operations

The pilot uses the Woven Cloudflare account, `cflag/staging`, the dedicated Flagship app `3f0750d0-73ce-4a0c-aa88-20d7bc54f2f7`, and the `cflag-staging-api`, `cflag-staging-report`, and `cflag-staging-fixture` Workers. Administration and the synthetic application are protected by separate Access applications. Their current hostnames are `cflag-stage-api.sow.foo` and `cflag-stage-app.sow.foo`. The report Worker has no public route. The staging configuration rejects the local Flagship fixture and fault injection.

The administrator is an Access service token allowed by the staging policy and by `CFLAG_ADMIN_ACTORS`. The service credential and the fixture subject key are in the 1Password Work vault. The API's Flagship credential is scoped to the staging app. Supply the service token to the qualification scripts through `CFLAG_STAGE_ACCESS_CLIENT_ID` and `CFLAG_STAGE_ACCESS_CLIENT_SECRET`. Treat all generated identities and facts as synthetic.

## Reproducing the workload

Use a new confirmed staging run with an empty fact ledger, an enrollment window long enough for the measurement and a separate conversion metric. The harness rejects any existing facts or nonzero watermark before generating load. The historical recorded run used 100% coverage, a 60-second attribution window and a 60-second delivery grace; it included warmup facts and predates this empty-ledger check. Before building the staging Workers, set `CFLAG_BENCHMARK_RUN_ID` to that run, `CFLAG_BENCHMARK_AUDIENCE` to the fixture Access application's audience, and `CFLAG_BENCHMARK_ACTOR` to the permitted service token's client ID. Add `cflag-benchmark` alongside `cflag-fixture` in the JSON `CFLAG_PRODUCERS` list. Deploy the staging API and fixture with their existing secrets and Access protection. This temporarily enables a run-scoped, authenticated benchmark endpoint.

Set `CFLAG_STAGE_ACCESS_CLIENT_ID` and `CFLAG_STAGE_ACCESS_CLIENT_SECRET` in the process environment, `CFLAG_PILOT_METRIC` to the run's conversion event, and `CFLAG_PILOT_OCCURRED_AT_MS` to a fixed timestamp within its enrollment window. Keep the same timestamp for a replay. Run `npm run smoke:staging-capacity` and retain its redacted JSON output. It generates 100,000 deterministic synthetic facts, deliberately replays batches, and overlaps reports with part of the workload. Use a fresh run for a fresh measurement. Afterward, rebuild and deploy the API and fixture without the benchmark variables or producer, and verify that the authenticated `/__pilot/stats` endpoint returns 404. Do not use real subjects or production resources.

## Checking a run

Use the run read endpoint to confirm the project, environment, revision, confirmed policy, schedule and finalization time. A publish failure stays in `publishing` for a retry or records `conflict` when the existing flag differs. Hold the pilot if the observed Flagship revision does not match the catalog, or if capture returns errors for an eligible action.

Submit a report with an idempotency key and check its returned status URL. `pending` or `running` means work remains. `failed` or a recurring `report_unavailable` indicates a failed refresh. The latest endpoint keeps the last completed snapshot available while another job runs. `404 report_not_ready` means no snapshot has completed.

A complete snapshot with zero assigned units does not establish successful capture. Compare application receipts with the assigned counts and watermark. An interim result is descriptive. A final result exposes `interval95PercentagePoints` only when its checks pass; otherwise `checks.suppressionReasons` identifies insufficient maturity, launch warning, sample-ratio mismatch, or crossover. A completed job with a suppressed interval is different from an unfinished job.

Review Worker Logs and traces for `capture_failure`, `outcome_skipped`, `report_dispatch_failed`, `report_failed`, `report_completed`, and `aggregate_completed`. The aggregate event contains SQLite row accounting without event bodies or subject identities. The report completion event records elapsed job time. Logs can be sampled. Reconcile exact counts from acknowledged receipts and the fact owner rather than estimating them from telemetry. Alert when capture failures or report dispatch failures occur, when a report stays pending beyond the tested budget, or when latest does not advance after an expected schedule. Stop enrollment and hold interpretation while these conditions remain unresolved.

## Testable alert queries

Workers Logs exposes structured `event`, `runId`, and `durationMs` attributes. In the Cloudflare SQL query tool, set the time range to the previous 15 minutes and the scope to the Woven account. For example, a threshold above zero for this query identifies failed report attempts:

```sql
SELECT COUNT(*) AS value
FROM logs.workersLogs
WHERE accountTag = '4d90c2d31b480584f8f878d2f62848ab'
  AND scriptName = 'cflag-staging-report'
  AND attributes['event'] = 'report_failed'
```

Use the same filter with `report_completed` to test the query against known successful scheduled and manual jobs. For the application, filter `scriptName = 'cflag-staging-fixture'` and `attributes['event'] = 'capture_failure'`. The enabled `cflag staging capture and report failures` monitor evaluates these events every 15 minutes and sends to `asmith@wovensolutions.com`. Cloudflare accepted a test notification and recorded it as sent. The qualification failure query scanned about 2.49 GB across a 15-minute account window. Check the query scope and expected cost before scheduling it. Staging query results are sampled telemetry, so a zero count does not establish complete capture or exact event accounting. Check receipts and report state separately.

## Retention and manual cleanup

Retain pilot facts and their report dependencies for seven days after final verification. Keep the Flagship policy, catalog, fact receipts, job inputs, snapshots and evidence together for that period. Afterward, an operator checks that no active or pending report, replay obligation, or review depends on the run before scheduling cleanup. Preserve the redacted verification evidence and record the cleanup boundary.

An opt-in, scoped retirement workflow and its external-copy and restore requirements are described in [retention operations](retention.md). It is disabled by default and has only been rehearsed locally. The manual steps below remain applicable until that workflow is explicitly enabled and qualified for the target scope.

For an expired run, pause the staging scheduler and application ingress, wait for active requests and report leases to settle, then inspect the run's catalog jobs and snapshots. Retire the catalog run and its dependent report records together with the corresponding run-local facts and deduplication history. Perform the operation only against the identified staging scope and run. Check that no job can be retried against deleted facts, that adjacent runs remain readable, and that a post-boundary retry follows the recorded retention policy. Resume the scheduler and ingress after reconciliation. Cloudflare Data Studio can inspect the SQLite-backed objects by their scoped names. Record the exact executed queries and results in the cleanup record.

The measured workload, capture and report timings, database size, and retry classes are recorded in [hosted staging evidence](staging-evidence.md). Treat the observed single-event and 50-event p99 latencies and the 2.11-second full-size report as measured staging baselines. Hold the pilot when sustained capture latency exceeds the measured p99 or a report fails or exceeds the existing 10-second runner budget, and investigate before resuming.

For a manual cleanup, use Data Studio with the catalog object `catalog/cflag/staging` and the facts object `facts/cflag/staging/<runId>`. Pause the staging report Cron trigger, keep both Access applications protecting their hosts, and block ingress to both Workers. Verify that even the usual operator cannot reach them, and wait at least one full 120-second report lease after the last in-flight request. In the catalog, inspect `report_jobs` for the run and hold cleanup while any job is pending or running. Also resolve any incomplete publication or empty publish idempotency response before cleanup, since an empty response cannot be associated with a run by its JSON contents. Export the redacted evidence and record the run ID, revision, last snapshot and watermark. Confirm that the retention window and dependent review have ended. This is a future manual procedure and has not been executed against the retained staging runs.

In the catalog object, use the selected run ID for each step. Remove matching `api_idempotency` rows for draft and publish responses whose JSON `runId` matches the run, and report-job responses whose JSON string equals a job ID selected from `report_jobs` for that run. Then remove the matching `report_latest`, `report_snapshots`, `report_jobs`, `publish_intents`, `publish_audit`, `admin_audit`, and `runs` rows. Select rows by the run ID and check the affected counts at each step. `report_jobs` and `report_snapshots` store their run IDs in the JSON `record` column. Preserve unrelated rows and migrations.

In the fixture Worker’s `FixtureOperations` object named `cflag/staging`, identify experience and enrolled conversion rows in `operations` by the run ID in the serialized event ID (element 1 of the JSON array in `record.eventId`). Preserve rows from other runs. Unenrolled conversions can have a null event ID. Only remove those if the pilot’s operation inventory ties them to this run. Record any unassignable rows separately. Unbind the expired managed run from the fixture and retire its Flagship key after checking the key and policy digest still belong exclusively to that run.

In the selected facts object, delete the rows from `facts`, `run_contract`, and `final_receipt_gate`. Removing the catalog run before reopening ingress causes subsequent capture or report requests to reject the expired run. Retain the object's tables and SQLite metadata. Check that the catalog no longer resolves the expired run, no pending job refers to it, and an adjacent run and its latest snapshot remain readable. Restore the original Access policies and Cron trigger, and record the UTC time as the retry boundary. Data Studio statements are separate requests, so keep the pilot quiesced throughout the sequence.
