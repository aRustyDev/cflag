import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const runId = process.env.CFLAG_BENCHMARK_RUN_ID;
const clientId = process.env.CFLAG_STAGE_ACCESS_CLIENT_ID;
const clientSecret = process.env.CFLAG_STAGE_ACCESS_CLIENT_SECRET;
const metric = process.env.CFLAG_PILOT_METRIC;
const occurredAtMs = Number(process.env.CFLAG_PILOT_OCCURRED_AT_MS);
const api = process.env.CFLAG_STAGE_API_ORIGIN ?? "https://cflag-stage-api.sow.foo";
const fixture = process.env.CFLAG_STAGE_APP_ORIGIN ?? "https://cflag-stage-app.sow.foo";
if (!runId || !clientId || !clientSecret || !metric || !Number.isSafeInteger(occurredAtMs) || occurredAtMs < 0 || occurredAtMs > Date.now()) throw new Error("Missing staging benchmark configuration");
const headers = { "CF-Access-Client-Id": clientId, "CF-Access-Client-Secret": clientSecret, "User-Agent": "Mozilla/5.0 (compatible; cflag-staging-qualification/1.0)", "content-type": "application/json" };
const errors = {};
async function request(origin, path, method = "GET", body, key) {
  const requestHeaders = { ...headers };
  if (path === "/__pilot/capture") requestHeaders["X-Cflag-Benchmark-Run"] = runId;
  if (key) requestHeaders["Idempotency-Key"] = key;
  const response = await fetch(origin + path, { method, headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000), redirect: "error" });
  if (response.ok && path === "/__pilot/stats" && response.headers.get("X-Cflag-Benchmark-Run") !== runId) {
    await response.body?.cancel();
    throw new Error("Benchmark run identity unavailable or changed");
  }
  let data;
  try { data = await response.json(); } catch { throw new Error(`Unexpected response ${response.status}`); }
  if (!response.ok) { errors[String(response.status)] = (errors[String(response.status)] ?? 0) + 1; throw new Error(`HTTP ${response.status}: ${data.error ?? "request_failed"}`); }
  return data;
}
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];
const seenJobs = new Set();
async function report(label) {
  const started = performance.now();
  const job = await request(api, `/v1/runs/${runId}/report-jobs`, "POST", {}, `capacity-${label}-${randomUUID()}`);
  if (typeof job.jobId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(job.jobId) ||
      job.statusUrl !== `/v1/report-jobs/${job.jobId}` || seenJobs.has(job.jobId)) {
    throw new Error("Missing, crossed or repeated benchmark job");
  }
  seenJobs.add(job.jobId);
  for (let i = 0; i < 120; i++) {
    const status = await request(api, job.statusUrl);
    if (status.jobId !== job.jobId || status.runId !== runId) throw new Error("Benchmark report identity mismatch");
    if (status.state === "complete") {
      if (!Number.isSafeInteger(status.attempts) || status.attempts < 1 ||
          typeof status.snapshotId !== "string" || !status.snapshotId) throw new Error("Incomplete benchmark receipt");
      return { state: status.state, attempts: status.attempts, durationMs: performance.now() - started };
    }
    if (status.state === "failed") return { state: status.state, error: status.error, attempts: status.attempts, durationMs: performance.now() - started };
    await delay(500);
  }
  return { state: "timeout", durationMs: performance.now() - started };
}
const counts = { inserted: 0, duplicates: 0, rowsRead: 0, rowsWritten: 0, retries: 0 };
const sequences = new Set();
const latency = { single: [], baseline: [], concurrent: [] };
const reports = [];
let baselineStats;
const started = performance.now();
const initialStats = await request(fixture, "/__pilot/stats");
for (let batch = 0; batch < 2000; batch++) {
  const phase = batch < 800 ? "baseline" : "concurrent";
  if (batch === 800) baselineStats = await request(fixture, "/__pilot/stats");
  if (batch === 800 || (batch > 800 && batch % 300 === 0)) {
    reports.push(report(String(batch)).catch(error => ({ state: "error", error: String(error) })));
  }
  const events = [];
  for (let i = 0; i < 25; i++) {
    const subject = `capacity-${batch}-${i}`;
    const common = { schemaVersion: 1, subjectKey: subject, occurredAtMs, policyRevision: 1 };
    events.push({ ...common, eventId: `${subject}-exposure`, kind: "exposure", arm: (batch * 25 + i) % 2 ? "treatment" : "control" });
    events.push({ ...common, eventId: `${subject}-outcome`, kind: "outcome", conversionEvent: metric });
  }
  const requests = phase === "baseline" && batch % 100 === 0 ? events.map(event => [event]) : [events];
  const batchReceipts = [];
  for (const requestEvents of requests) {
    const time = performance.now();
    let result;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { result = await request(fixture, "/__pilot/capture", "POST", requestEvents); break; }
      catch (error) { if (attempt === 2) throw error; counts.retries++; await delay(500 * (attempt + 1)); }
    }
    latency[requestEvents.length === 1 ? "single" : phase].push(performance.now() - time);
    assert.equal(result.receipts.length, requestEvents.length);
    counts.inserted += result.inserted;
    counts.duplicates += result.duplicates;
    counts.rowsRead += result.accounting.rowsRead;
    counts.rowsWritten += result.accounting.rowsWritten;
    assert.equal(result.inserted + result.duplicates, requestEvents.length);
    for (const [index, receipt] of result.receipts.entries()) {
      assert.equal(receipt.eventId, requestEvents[index].eventId);
      assert.equal(receipt.producerId, "cflag-benchmark");
      assert(Number.isSafeInteger(receipt.sequence) && receipt.sequence > 0);
      assert(!sequences.has(receipt.sequence));
      sequences.add(receipt.sequence);
      batchReceipts.push(receipt);
    }
  }
  if (batch % 100 === 0) {
    console.error(`Progress ${batch * 50}/100000 acknowledged facts (${phase})`);
    const retry = await request(fixture, "/__pilot/capture", "POST", events);
    assert.equal(retry.duplicates, 50);
    assert.deepEqual(retry.receipts, batchReceipts);
  }
}
const reportResults = await Promise.all(reports);
const stats = await request(fixture, "/__pilot/stats");
assert.equal(sequences.size, 100000);
assert.equal(stats.total, 100000);
assert.equal(stats.exposures, 50000);
assert.equal(stats.outcomes, 50000);
assert.equal(stats.watermark, 100000);
const summary = { runId, events: sequences.size, counts, initialStats, baselineStats, stats, elapsedMs: performance.now() - started, capture: Object.fromEntries(Object.entries(latency).map(([phase, values]) => [phase, { requests: values.length, totalRequestMs: values.reduce((total, value) => total + value, 0), p50Ms: percentile(values, 0.5), p95Ms: percentile(values, 0.95), p99Ms: percentile(values, 0.99) }])), reports: reportResults, errors };
console.log(JSON.stringify(summary, null, 2));
assert.equal(reportResults.length, 5);
assert(reportResults.every(report => report.state === "complete"), "A concurrent report did not complete");
