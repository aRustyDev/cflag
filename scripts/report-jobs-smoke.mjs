import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const root = await mkdtemp(join(tmpdir(), "cflag-catalog-"));
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com";
const audience = "fixture-audience";
const sign = async (claims = {}) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-operator").setExpirationTime("1h").sign(privateKey);
const token = await sign();
const base = "http://127.0.0.1:18797";
const env = { ...process.env, CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_PRODUCERS: JSON.stringify(["cflag-fixture", "fixture-second"]), CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server;
let output = "";
let launch = 0;
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18797"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", (chunk) => output += chunk);
  server.stderr.on("data", (chunk) => output += chunk);
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await fetch(`${base}/__poc/smoke`)).ok) return; } catch {}
    await delay(500);
  }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise((resolve) => server.once("exit", resolve));
  process.kill(-server.pid, "SIGTERM");
  await done;
}
async function req(path, method = "GET", body, key = "draft-key", assertion = token) {
  const headers = { "Cf-Access-Jwt-Assertion": assertion, "Idempotency-Key": key, "content-type": "application/json" };
  return fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const explorer = `${base}/cdn-cgi/local/explorer/api`;
async function query(sql) {
  const response = await fetch(`${explorer}/workers/durable_objects/namespaces/cflag-api-ExperimentCatalog/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "catalog/cflag/local", queries: [{ sql }] }) });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result[0].rows;
}
async function test(action, id, extra = {}) {
  const response = await fetch(`${base}/__poc/report-test`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, id, ...extra }) });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
async function schedule(time) {
  let response;
  for (let attempt = 0; attempt < 20; attempt++) {
    response = await fetch(`${explorer}/local/scheduled?worker=cflag-report`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cron: "*/15 * * * *", scheduled_time: time }) });
    if (response.status !== 502) break;
    await delay(250);
  }
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).result.outcome, "ok");
}
async function submit(id, key, lost = true) {
  return fetch(`${base}/v1/runs/${id}/report-jobs`, { method: "POST", headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": key, ...(lost ? { "X-Cflag-Test-Fault": "lost-kickoff" } : {}) }, body: "{}" });
}
async function record(id) {
  const rows = await query(`SELECT record FROM report_jobs WHERE id = '${id}'`);
  return JSON.parse(rows[0][0]);
}
async function patch(id, json) {
  await query(`UPDATE report_jobs SET record = json_patch(record, '${JSON.stringify(json)}') WHERE id = '${id}'`);
}
try {
  await start();
  const now = Date.now();
  const create = await req("/v1/runs", "POST", { flagKey: "report-run", startsAtMs: now - 1800000, endsAtMs: now + 3600000, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" });
  assert.equal(create.status, 201);
  const run = await create.json();
  assert.equal((await submit(run.runId, "draft")).status, 409);
  assert.equal((await fetch(`${base}/__poc/setup-ledger`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId }) })).status, 200);
  const response = await submit(run.runId, "manual");
  assert.equal(response.status, 202);
  const accepted = await response.json();
  assert.equal((await submit(run.runId, "manual")).status, 202);
  assert.deepEqual(await (await submit(run.runId, "manual")).json(), accepted);
  await stop(); await start();
  const status = await (await req(accepted.statusUrl)).json();
  assert.equal(status.state, "pending");
  const first = await test("claim", accepted.jobId);
  assert.equal(first.attempts, 1);
  assert(first.leaseUntilMs - Date.now() > 118000 && first.leaseUntilMs - Date.now() <= 120000);
  assert.equal(await test("claim", accepted.jobId), null);
  assert.equal(await test("watermark", accepted.jobId, { token: first.leaseToken, value: 0 }), true);
  await patch(accepted.jobId, { leaseUntilMs: 0 });
  const second = await test("claim", accepted.jobId);
  assert.equal(second.attempts, 2);
  assert.equal(second.watermark, 0);
  assert.equal(second.asOfMs, first.asOfMs);
  for (const action of ["watermark", "failure", "complete"]) assert.equal(await test(action, accepted.jobId, { token: first.leaseToken, value: 0 }), false);
  assert.equal(await test("failure", accepted.jobId, { token: second.leaseToken }), true);
  const afterFailure = await record(accepted.jobId);
  assert(afterFailure.retryAtMs - Date.now() > 58000);
  await patch(accepted.jobId, { retryAtMs: 0 });
  const third = await test("claim", accepted.jobId);
  assert.equal(third.attempts, 3);
  assert.equal(await test("failure", accepted.jobId, { token: third.leaseToken }), true);
  assert.equal((await record(accepted.jobId)).state, "failed");
  const backoffResponse = await submit(run.runId, "backoff");
  const backoffJob = await backoffResponse.json();
  const backoffClaim = await test("claim", backoffJob.jobId);
  assert.equal(await test("failure", backoffJob.jobId, { token: backoffClaim.leaseToken }), true);
  const afterFirstFailure = await record(backoffJob.jobId);
  assert(afterFirstFailure.retryAtMs - Date.now() > 28000);
  assert.equal(await test("claim", backoffJob.jobId), null);
  const recoveryResponse = await submit(run.runId, "recover");
  const recoveryJob = await recoveryResponse.json();
  const recoveryClaim = await test("claim", recoveryJob.jobId);
  assert.equal(await test("watermark", recoveryJob.jobId, { token: recoveryClaim.leaseToken, value: 0 }), true);
  const factResponse = await fetch(`${base}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId, events: [{ schemaVersion: 1, eventId: "later", occurredAtMs: now, kind: "exposure", subjectKey: "subject", policyRevision: 1, arm: "control" }] }) });
  assert.equal(factResponse.status, 200, await factResponse.clone().text());
  await patch(recoveryJob.jobId, { leaseUntilMs: 0 });
  await schedule(Math.floor(now / 900000) * 900000);
  const recovered = await record(recoveryJob.jobId);
  assert.equal(recovered.state, "complete");
  assert.equal(recovered.attempts, 2);
  assert.equal(recovered.watermark, 0);
  assert.equal(recovered.asOfMs, recoveryClaim.asOfMs);
  assert.equal(recovered.aggregate.control.assigned, 0);
  const fresh = await submit(run.runId, "fresh");
  const freshJob = await fresh.json();
  const slot = Math.floor(now / 900000) * 900000;
  await schedule(slot);
  assert.equal((await record(freshJob.jobId)).state, "complete");
  await schedule(slot);
  const jobs = (await query("SELECT record FROM report_jobs WHERE dedupe_key IS NOT NULL")).map(row => JSON.parse(row[0]));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].attempts, 1);
  const future = Math.ceil(run.finalizeAtMs / 900000) * 900000;
  await schedule(future);
  await schedule(future + 900000);
  const finalJobs = (await query("SELECT record FROM report_jobs WHERE dedupe_key LIKE 'final/%' ")).map(row => JSON.parse(row[0]));
  assert.equal(finalJobs.length, 1);
  assert.equal(finalJobs[0].watermark, null);
  assert.equal(finalJobs[0].state, "pending");
  const immediateResponse = await submit(run.runId, "immediate", false);
  const immediate = await immediateResponse.json();
  let immediateStatus;
  for (let attempt = 0; attempt < 40; attempt++) {
    immediateStatus = await (await req(immediate.statusUrl)).json();
    if (immediateStatus.state === "complete") break;
    await delay(250);
  }
  assert.equal(immediateStatus.state, "complete");
  const closedResponse = await req("/v1/runs", "POST", { flagKey: "closed-run", startsAtMs: now - 3600000, endsAtMs: now - 10000, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" }, "closed");
  const closed = await closedResponse.json();
  assert.equal((await fetch(`${base}/__poc/setup-ledger`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: closed.runId }) })).status, 200);
  await schedule(Math.ceil(closed.finalizeAtMs / 900000) * 900000);
  const closedRows = await query(`SELECT record FROM report_jobs WHERE dedupe_key = 'final/${closed.runId}/${closed.revision}'`);
  const closedJob = JSON.parse(closedRows[0][0]);
  assert.equal(closedJob.state, "complete");
  assert.equal(closedJob.watermark, 0);
  assert.equal(closedJob.phase, "final");
  console.log("PASS durable jobs, cron deduplication, pinned inputs, lease fencing and retry limits");
} catch (error) { console.error(output); throw error; }
finally { await stop(); await rm(root, { recursive: true, force: true }); }
