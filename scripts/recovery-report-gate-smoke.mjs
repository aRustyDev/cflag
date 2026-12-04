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
    try { if ((await post("/__poc/recovery-admission", { action: "status" })).ok) return; } catch {}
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
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), true);
  const now = Date.now();
  const create = await post("/v1/runs", { flagKey: "recovery-report", startsAtMs: now - 1800000, endsAtMs: now + 3600000, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" }, { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": "create" });
  assert.equal(create.status, 201, await create.clone().text());
  const run = await create.json();
  assert.equal(await (await post("/__poc/recovery-facts-initialize", { runId: run.runId })).json(), true);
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

  // A declined claim is ambiguous: it may also mean a different runner is
  // still active. Its admission must survive a restart until resolved.
  assert.equal((await report(first.jobId)).status, 503);
  const declined = await gate("outstanding");
  assert.equal(declined.operations.length, 1);
  assert.deepEqual(declined.operations[0].context, { type: "report-job", jobId: first.jobId });
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), declined);
  assert.equal(await gate("finish", { id: declined.operations[0].id }), true);

  const second = await submit(run.runId, "uncertain");
  await query("CREATE TRIGGER reject_recovery_snapshot BEFORE UPDATE ON report_jobs WHEN json_extract(NEW.record, '$.state') = 'complete' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  assert.equal((await report(second.jobId)).status, 503);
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
  assert.notEqual((await failedTick.json()).result.outcome, "ok");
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
  // Test-only resolution follows inspection of the failed synthetic job.
  assert.equal(await gate("finish", { id: scheduledPending.id }), true);
  await query("DROP TRIGGER reject_recovery_snapshot");
  assert.equal(await gate("open", { generation: 3 }), true);
  await query("DELETE FROM report_latest");
  await query("DELETE FROM report_snapshots");
  await query("DELETE FROM report_migrations");
  await query("UPDATE report_jobs SET record = json_remove(record, '$.snapshotId') WHERE json_extract(record, '$.state') = 'complete'");
  // More than two batches of inert records force bounded reconciliation.
  await query(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < 105) INSERT INTO report_jobs(id, dedupe_key, record) SELECT printf('fixture-%03d', x), NULL, '{"state":"pending"}' FROM n`);
  const armed = await post("/__poc/recovery-migration", { action: "arm", value: 1500 });
  assert.equal(armed.status, 200, await armed.clone().text()); assert.equal(await armed.json(), true);
  assert((await gate("deferred-catalog"))?.revision >= 1, "the alarm intent must exist before the alarm fires");
  assert.deepEqual(await gate("hold"), { state: "held", generation: 4, active: 0 });
  let deferred = null;
  for (let i = 0; i < 60 && !deferred; i++) { await delay(100); deferred = await gate("deferred-catalog"); }
  assert(deferred && deferred.revision >= 1, "held alarm must be durably deferred");
  assert.deepEqual(await query("SELECT name FROM report_migrations"), []);
  assert.equal(await gate("open", { generation: 4 }), false);
  await stop(); await start();
  // Let the already-scheduled alarm reach the gate and its entry marker clear
  // before exercising the deterministic batch progression below.
  await delay(2000);
  deferred = await gate("deferred-catalog");
  assert(deferred && deferred.revision >= 1);
  assert.equal(await gate("open", { generation: 4 }), false);
  const recovery = await gate("begin-catalog-recovery", { generation: 4 });
  assert(recovery?.id);
  assert.equal(await gate("simulate-catalog-alarm"), null);
  assert.equal(await gate("complete-catalog-recovery", { id: recovery.id, revision: recovery.revision }), false);
  assert.equal(await gate("open", { generation: 4 }), false);
  assert.equal(await gate("finish", { id: recovery.id }), true);
  const resume = async () => {
    const response = await post("/__poc/recovery-migration", { action: "resume", value: 4 });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  assert.equal(await resume(), false, "one batch cannot clear a larger migration");
  assert.deepEqual(await gate("status"), { state: "held", generation: 4, active: 0 });
  assert(await gate("deferred-catalog"), "the alarm intent must survive partial recovery");
  assert.equal(await gate("open", { generation: 4 }), false);
  assert.equal((await query("SELECT last_id FROM report_migration_progress")).length, 1);
  await stop(); await start();
  assert(await gate("deferred-catalog"), "the deferred intent must survive restart");
  assert.equal((await query("SELECT last_id FROM report_migration_progress")).length, 1);
  assert.equal(await gate("open", { generation: 4 }), false);
  const interrupted = await post("/__poc/recovery-migration", { action: "resume-fail-after-batch", value: 4 });
  assert.equal(interrupted.status, 500, "a lost batch result must not release its lease");
  const interruptedOperations = await gate("outstanding");
  assert.equal(interruptedOperations.operations.length, 1);
  assert.deepEqual(interruptedOperations.operations[0].context, { type: "catalog-recovery" });
  assert.deepEqual(await gate("status"), { state: "draining", generation: 4, active: 1 });
  assert.equal(await gate("open", { generation: 4 }), false);
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), interruptedOperations);
  assert(await gate("deferred-catalog"));
  // Local synthetic resolution only, after the failed process was stopped.
  assert.equal(await gate("finish", { id: interruptedOperations.operations[0].id }), true);
  assert.equal(await gate("open", { generation: 4 }), false);
  assert.equal(await resume(), true);
  assert.equal((await query("SELECT name FROM report_migrations")).length, 1);
  assert((await query("SELECT id FROM report_snapshots")).length > 0);
  assert.equal(await gate("deferred-catalog"), null);
  assert.deepEqual(await gate("status"), { state: "held", generation: 4, active: 0 });
  assert.equal(await (await post("/__poc/recovery-migration", { action: "alarm-frozen", value: 0 })).json(), true);
  assert.equal(await (await post("/__poc/recovery-migration", { action: "thaw", value: 0 })).json(), false, "held gate cannot thaw");
  assert.equal(await gate("open", { generation: 4 }), true);
  assert.equal(await (await post("/__poc/recovery-migration", { action: "thaw", value: 0 })).json(), true);
  await delay(500); // Let the rearmed no-op migration settle before reseeding.
  await query("DELETE FROM report_jobs WHERE id LIKE 'fixture-%'");
  await query("DELETE FROM report_latest");
  await query("DELETE FROM report_snapshots");
  await query("DELETE FROM report_migrations");
  await query("UPDATE report_jobs SET record = json_remove(record, '$.snapshotId') WHERE json_extract(record, '$.state') = 'complete'");
  const normalAlarm = await post("/__poc/recovery-migration", { action: "arm", value: 200 });
  assert.equal(await normalAlarm.json(), true);
  let migrated = [];
  for (let i = 0; i < 60 && !migrated.length; i++) { await delay(100); migrated = await query("SELECT name FROM report_migrations"); }
  assert.equal(migrated.length, 1, "an admitted alarm must resume migration");
  assert((await query("SELECT id FROM report_snapshots")).length > 0);
  const normalIntent = await gate("deferred-catalog");
  assert(normalIntent && normalIntent.revision > deferred.revision, "a fired alarm keeps its intent until held reconciliation");
  let normalStatus = await gate("status");
  for (let i = 0; normalStatus.active && i < 30; i++) { await delay(100); normalStatus = await gate("status"); }
  assert.deepEqual(normalStatus, { state: "open", generation: 4, active: 0 });
  assert.deepEqual(await gate("hold"), { state: "held", generation: 5, active: 0 });
  assert.equal(await gate("open", { generation: 5 }), false);
  const normalReconcile = await post("/__poc/recovery-migration", { action: "resume", value: 5 });
  assert.equal(normalReconcile.status, 200, await normalReconcile.clone().text()); assert.equal(await normalReconcile.json(), true);
  assert.equal(await gate("deferred-catalog"), null);
  assert.equal(await gate("open", { generation: 5 }), true);
  let previousRevision = normalIntent.revision;
  for (const [action, generation] of [["arm-fail-before", 6], ["arm-fail-after", 7]]) {
    const failedArm = await post("/__poc/recovery-migration", { action, value: 3000 });
    assert.equal(failedArm.status, 500, `${action} must fail the scheduling request`);
    const intent = await gate("deferred-catalog");
    assert(intent && intent.revision > previousRevision, "new alarm intents must use a monotonic revision");
    previousRevision = intent.revision;
    const outstanding = await gate("outstanding");
    assert.equal(outstanding.operations.length, 1);
    assert.deepEqual(outstanding.operations[0].context, { type: "catalog-alarm" });
    assert.deepEqual(await gate("hold"), { state: "draining", generation, active: 1 });
    await stop(); await start();
    const afterRestart = await gate("deferred-catalog");
    assert(afterRestart && afterRestart.revision >= intent.revision, "intent must survive restart; an alarm firing may advance its revision");
    previousRevision = afterRestart.revision;
    assert.equal(await gate("open", { generation }), false);
    assert.equal(await gate("begin-catalog-recovery", { generation }), null, "an unresolved scheduling lease must block reconciliation");
    // Disposable test resolution: the process was stopped and the synthetic
    // interrupted handler can no longer be running. This is not production proof.
    assert.equal(await gate("finish", { id: outstanding.operations[0].id }), true);
    assert.equal(await gate("open", { generation }), false, "the recorded intent must still block reopening");
    const reconcile = await post("/__poc/recovery-migration", { action: "resume", value: generation });
    assert.equal(reconcile.status, 200, await reconcile.clone().text()); assert.equal(await reconcile.json(), true);
    assert.equal(await gate("deferred-catalog"), null);
    assert.equal(await gate("open", { generation }), true);
    await delay(3500);
    assert.equal(await gate("deferred-catalog"), null, "reconciliation must cancel any pending synthetic alarm");
  }
  console.log("PASS local report admission, durable alarm deferral, guarded resume and restart");
} finally { await stop(); await rm(root, { recursive: true, force: true }); }
