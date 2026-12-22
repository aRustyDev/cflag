import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";

const facts = new Map();
let reports = 0;
let capturesWhileReporting = 0;
let reportRunning = false;
let failReports = false;
let corruptReports = false;
let observedRun;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  const reply = (status, value) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
  if (req.url === "/__pilot/capture" && req.method === "POST") {
    assert.equal(req.headers["x-cflag-benchmark-run"], "pilot-run");
    if (reportRunning) capturesWhileReporting++;
    let inserted = 0;
    const receipts = body.map(event => {
      let stored = facts.get(event.eventId);
      if (!stored) { stored = { producerId: "cflag-benchmark", eventId: event.eventId, sequence: facts.size + 1 }; facts.set(event.eventId, stored); inserted++; }
      return stored;
    });
    return reply(200, { ok: true, inserted, duplicates: body.length - inserted, receipts, accounting: { rowsRead: body.length - inserted, rowsWritten: inserted } });
  }
  if (req.url === "/__pilot/stats" && observedRun) res.setHeader("X-Cflag-Benchmark-Run", observedRun);
  if (req.url === "/__pilot/stats") return reply(200, { total: facts.size, exposures: facts.size / 2, outcomes: facts.size / 2, watermark: facts.size, databaseBytes: facts.size * 128, rowsRead: facts.size });
  if (req.url === "/v1/runs/pilot-run/report-jobs") {
    reports++;
    reportRunning = true;
    const jobId = String(corruptReports && reports === 5 ? 1 : reports);
    return reply(202, { jobId, statusUrl: corruptReports && reports === 4 ? "/v1/report-jobs/other" : `/v1/report-jobs/${jobId}` });
  }
  if (req.url.startsWith("/v1/report-jobs/")) {
    const id = req.url.split("/").at(-1);
    await new Promise(resolve => setTimeout(resolve, 10));
    reportRunning = false;
    return reply(200, { state: failReports ? "failed" : "complete", attempts: 1,
      jobId: corruptReports && id === "1" ? "other" : id,
      runId: corruptReports && id === "2" ? "retained-pilot" : "pilot-run",
      snapshotId: corruptReports && id === "3" ? undefined : "snapshot-" + id });
  }
  return reply(404, { error: "not_found" });
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
async function runHarness() {
  const child = spawn(process.execPath, ["scripts/staging-capacity.mjs"], { env: { ...process.env, CFLAG_BENCHMARK_RUN_ID: "pilot-run", CFLAG_PILOT_METRIC: "synthetic", CFLAG_PILOT_OCCURRED_AT_MS: String(Date.now() - 1000), CFLAG_STAGE_ACCESS_CLIENT_ID: "fixture", CFLAG_STAGE_ACCESS_CLIENT_SECRET: "fixture", CFLAG_STAGE_API_ORIGIN: origin, CFLAG_STAGE_APP_ORIGIN: origin }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", chunk => output += chunk);
  child.stderr.on("data", chunk => errors += chunk);
  const exit = await new Promise(resolve => child.once("exit", resolve));
  return { exit, errors, result: output ? JSON.parse(output) : null };
}
try {
  for (observedRun of [undefined, "retained-pilot"]) {
    const rejected = await runHarness();
    assert.equal(rejected.exit, 1);
    assert.match(rejected.errors, /Benchmark run identity unavailable or changed/);
    assert.equal(facts.size, 0);
    assert.equal(reports, 0);
  }
  observedRun = "pilot-run";
  const { exit, errors, result } = await runHarness();
  assert.equal(exit, 0, errors);
  assert.equal(result.events, 100000);
  assert.equal(result.baselineStats.total, 40000);
  assert.equal(result.stats.total, 100000);
  assert.equal(reports, 5);
  assert(capturesWhileReporting > 0);
  assert(result.reports.every(report => report.state === "complete"));

  failReports = true;
  facts.clear();
  const failure = await runHarness();
  assert.equal(failure.exit, 1);
  assert.match(failure.errors, /A concurrent report did not complete/);
  assert(failure.result.reports.every(report => report.state === "failed"));
  failReports = false;
  corruptReports = true;
  reports = 0;
  facts.clear();
  const crossed = await runHarness();
  assert.equal(crossed.exit, 1);
  assert.match(crossed.errors, /A concurrent report did not complete/);
  assert.deepEqual(crossed.result.reports.map(r => r.state), Array(5).fill("error"));
  assert.deepEqual(crossed.result.reports.map(r => r.error), [
    "Error: Benchmark report identity mismatch", "Error: Benchmark report identity mismatch",
    "Error: Incomplete benchmark receipt", "Error: Missing, crossed or repeated benchmark job",
    "Error: Missing, crossed or repeated benchmark job",
  ]);
  console.log("PASS workload accounting, replay, and successful, failed and crossed concurrent reports");
} finally {
  await new Promise(resolve => server.close(resolve));
}
