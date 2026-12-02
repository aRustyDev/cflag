import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";

const facts = new Map();
let reports = 0;
let captureRequests = 0;
let capturesWhileReporting = 0;
let reportRunning = false;
let failReports = false;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  const reply = (status, value) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
  if (req.url === "/__pilot/capture" && req.method === "POST") {
    captureRequests++;
    if (reportRunning) capturesWhileReporting++;
    let inserted = 0;
    const receipts = body.map(event => {
      let stored = facts.get(event.eventId);
      if (!stored) { stored = { producerId: "cflag-benchmark", eventId: event.eventId, sequence: facts.size + 1 }; facts.set(event.eventId, stored); inserted++; }
      return stored;
    });
    return reply(200, { ok: true, inserted, duplicates: body.length - inserted, receipts, accounting: { rowsRead: body.length - inserted, rowsWritten: inserted } });
  }
  if (req.url === "/__pilot/stats") return reply(200, { total: facts.size, exposures: facts.size / 2, outcomes: facts.size / 2, watermark: facts.size, databaseBytes: facts.size * 128, rowsRead: facts.size });
  if (req.url === "/v1/runs/pilot-run/report-jobs") { reports++; reportRunning = true; return reply(202, { jobId: String(reports), statusUrl: `/v1/report-jobs/${reports}` }); }
  if (req.url.startsWith("/v1/report-jobs/")) { await new Promise(resolve => setTimeout(resolve, 10)); reportRunning = false; return reply(200, { state: failReports ? "failed" : "complete", attempts: 1 }); }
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
  assert(failure.result.events < 100000, "Capture must stop after a report failure is observed");
  assert(failure.result.reports.length > 0);
  assert(failure.result.reports.every(report => report.state === "failed"));

  failReports = false;
  facts.clear();
  facts.set("preexisting", { producerId: "cflag-benchmark", eventId: "preexisting", sequence: 1 });
  const priorCaptures = captureRequests, priorReports = reports;
  const nonempty = await runHarness();
  assert.equal(nonempty.exit, 1);
  assert.match(nonempty.errors, /fresh empty run/);
  assert.equal(nonempty.result.events, 0);
  assert.equal(captureRequests, priorCaptures);
  assert.equal(reports, priorReports);
  assert.equal(facts.size, 1);
  console.log("PASS workload accounting, replay, concurrent report failures, and nonempty run hold");
} finally {
  await new Promise(resolve => server.close(resolve));
}
