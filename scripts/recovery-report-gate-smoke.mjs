import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const root = await mkdtemp(join(tmpdir(), "cflag-recovery-report-"));
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "local-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com", audience = "fixture-audience";
const token = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "local-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-operator").setExpirationTime("1h").sign(privateKey);
const base = "http://127.0.0.1:18814", explorer = `${base}/cdn-cgi/local/explorer/api`;
const env = { ...process.env, CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_RECOVERY_TEST_GATE: "1", CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
for (const key of Object.keys(env)) if ((key.startsWith("CLOUDFLARE_") && key !== "CLOUDFLARE_DEV_REGISTRY_PATH") || key.startsWith("CF_API_")) delete env[key];
let server, output = "", launch = 0;
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18814"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", data => output += data); server.stderr.on("data", data => output += data);
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await fetch(`${base}/__poc/smoke`)).ok) return; } catch {}
    await delay(500);
  }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise(resolve => server.once("exit", resolve));
  process.kill(-server.pid, "SIGTERM"); await done; server = undefined;
}
async function post(path, body, extra = {}) {
  return fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
}
async function gate(action, args = {}) {
  const response = await post("/__poc/recovery-admission", { action, ...args });
  assert.equal(response.status, 200, await response.clone().text()); return response.json();
}
async function query(sql) {
  const response = await post("/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-api-ExperimentCatalog/query", { durable_object_name: "catalog/cflag/local", queries: [{ sql }] });
  assert.equal(response.status, 200, await response.clone().text()); return (await response.json()).result[0].rows;
}
async function report(jobId) { return post("/__poc/recovery-report", { jobId }); }
async function job(jobId) { return JSON.parse((await query(`SELECT record FROM report_jobs WHERE id = '${jobId}'`))[0][0]); }
async function schedule() {
  let response;
  for (let i = 0; i < 20; i++) {
    response = await post("/cdn-cgi/local/explorer/api/local/scheduled?worker=cflag-report", { cron: "*/15 * * * *", scheduled_time: Date.now() });
    if (response.status !== 502) return response;
    await delay(250);
  }
  throw new Error(`Local scheduler unavailable: ${await response.text()}`);
}
async function submit(runId, key) {
  const response = await post(`/v1/runs/${runId}/report-jobs`, {}, { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": key, "X-Cflag-Test-Fault": "lost-kickoff" });
  assert.equal(response.status, 202, await response.clone().text()); return response.json();
}
try {
  await start();
  assert.equal(await gate("open", { generation: 0 }), true);
  const now = Date.now();
  const create = await post("/v1/runs", { flagKey: "recovery-report", startsAtMs: now - 1800000, endsAtMs: now + 3600000, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" }, { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": "create" });
  assert.equal(create.status, 201, await create.clone().text());
  const run = await create.json();
  assert.equal((await post("/__poc/setup-ledger", { runId: run.runId })).status, 200);
  const first = await submit(run.runId, "first");
  const before = await job(first.jobId);
  assert.equal(before.state, "pending");
  assert.deepEqual(await gate("hold"), { state: "held", generation: 1, active: 0 });
  assert.equal((await report(first.jobId)).status, 503);
  const heldSchedule = await schedule();
  assert.equal(heldSchedule.status, 200, await heldSchedule.clone().text());
  assert.notEqual((await heldSchedule.json()).result.outcome, "ok");
  assert.deepEqual(await job(first.jobId), before);
  assert.equal(await gate("open", { generation: 1 }), true);
  assert.equal((await report(first.jobId)).status, 200);
  assert.equal((await job(first.jobId)).state, "complete");
  assert.deepEqual(await gate("status"), { state: "open", generation: 1, active: 0 });

  const second = await submit(run.runId, "uncertain");
  await query("CREATE TRIGGER reject_recovery_snapshot BEFORE UPDATE ON report_jobs WHEN json_extract(NEW.record, '$.state') = 'complete' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  assert.equal((await report(second.jobId)).status, 200);
  const failed = await job(second.jobId);
  assert.equal(failed.state, "pending"); assert.equal(failed.error, "report_unavailable");
  const pending = await gate("outstanding");
  assert.equal(pending.operations.length, 1); assert.equal(pending.operations[0].kind, "report");
  assert.equal(pending.operations[0].generation, 1);
  assert.deepEqual(pending.operations[0].context, { type: "report-job", jobId: second.jobId });
  assert.equal(await gate("select-job", { id: pending.operations[0].id, jobId: first.jobId }), false);
  assert.deepEqual(await gate("outstanding"), pending);
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 2, active: 1 });
  assert.equal((await report(second.jobId)).status, 503);
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), pending);
  assert.deepEqual(await gate("status"), { state: "draining", generation: 2, active: 1 });
  assert.equal((await job(second.jobId)).state, "pending");
  // Local-only resolution after inspecting the synthetic failure and job state.
  assert.equal(await gate("finish", { id: pending.operations[0].id }), true);
  await query("DROP TRIGGER reject_recovery_snapshot");
  await query(`UPDATE report_jobs SET record = json_patch(record, '{"retryAtMs":0}') WHERE id = '${second.jobId}'`);
  assert.equal(await gate("open", { generation: 2 }), true);
  const scheduled = await schedule();
  assert.equal(scheduled.status, 200, await scheduled.clone().text());
  assert.equal((await scheduled.json()).result.outcome, "ok");
  assert.equal((await job(second.jobId)).state, "complete");
  assert.equal((await gate("status")).active, 0);
  const third = await submit(run.runId, "scheduled-failure");
  const fourth = await submit(run.runId, "scheduled-next");
  await query("CREATE TRIGGER reject_recovery_snapshot BEFORE UPDATE ON report_jobs WHEN json_extract(NEW.record, '$.state') = 'complete' BEGIN SELECT RAISE(ABORT, 'synthetic scheduler failure'); END");
  const failedTick = await schedule();
  assert.equal(failedTick.status, 200, await failedTick.clone().text());
  assert.equal((await failedTick.json()).result.outcome, "ok");
  assert.equal((await job(third.jobId)).error, "report_unavailable");
  assert.equal((await job(fourth.jobId)).attempts, 0);
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 3, active: 1 });
  const scheduledPending = (await gate("outstanding")).operations[0];
  assert.equal(scheduledPending.kind, "report");
  assert.equal(scheduledPending.context.type, "report-schedule");
  assert.equal(scheduledPending.context.jobId, third.jobId);
  assert(Number.isSafeInteger(scheduledPending.context.scheduledAtMs));
  await stop(); await start();
  assert.deepEqual((await gate("outstanding")).operations[0], scheduledPending);
  assert.equal((await job(fourth.jobId)).attempts, 0);
  console.log("PASS local report service and scheduler honor held admission and retain uncertain work across restart");
} finally { await stop(); await rm(root, { recursive: true, force: true }); }
