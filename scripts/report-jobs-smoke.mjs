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
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_PRODUCERS: JSON.stringify(["cflag-fixture", "fixture-second"]), CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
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
  const latestPath = `/v1/runs/${run.runId}/reports/latest`;
  const empty = await req(latestPath);
  assert.equal(empty.status, 404);
  assert.equal((await empty.json()).error, "report_not_ready");
  assert.equal((await req(latestPath, "GET", undefined, "x", "bad.token")).status, 401);
  assert.equal((await req("/v1/runs/missing/reports/latest")).status, 404);
  const firstResponse = await submit(run.runId, "snapshot-first");
  const firstJob = await firstResponse.json();
  const firstClaim = await test("claim", firstJob.jobId);
  assert.equal((await (await req(firstJob.statusUrl)).json()).state, "running");
  assert.equal(await test("watermark", firstJob.jobId, { token: firstClaim.leaseToken, value: 0 }), true);
  assert.equal(await test("complete", firstJob.jobId, { token: firstClaim.leaseToken }), true);
  const firstStatus = await (await req(firstJob.statusUrl)).json();
  assert.deepEqual(Object.keys(firstStatus).sort(), ["attempts", "error", "jobId", "runId", "snapshotId", "state"].sort());
  assert.equal(firstStatus.state, "complete");
  const firstSnapshot = await (await req(latestPath)).json();
  assert.equal(firstSnapshot.snapshotId, firstStatus.snapshotId);
  assert.equal(firstSnapshot.control.rate, null);
  assert.equal(firstSnapshot.absoluteLiftPercentagePoints, null);
  assert.equal(await test("complete", firstJob.jobId, { token: firstClaim.leaseToken }), false);
  const failedResponse = await submit(run.runId, "snapshot-failed");
  const failedJob = await failedResponse.json();
  const failedClaim = await test("claim", failedJob.jobId);
  assert.deepEqual(await (await req(latestPath)).json(), firstSnapshot);
  assert.equal(await test("failure", failedJob.jobId, { token: failedClaim.leaseToken }), true);
  assert.equal((await (await req(failedJob.statusUrl)).json()).error, "report_unavailable");
  assert.deepEqual(await (await req(latestPath)).json(), firstSnapshot);
  const duplicateResponse = await submit(run.runId, "snapshot-duplicate");
  const duplicateJob = await duplicateResponse.json();
  await patch(duplicateJob.jobId, { asOfMs: firstClaim.asOfMs, phase: firstClaim.phase });
  const duplicateClaim = await test("claim", duplicateJob.jobId);
  assert.equal(await test("watermark", duplicateJob.jobId, { token: duplicateClaim.leaseToken, value: 0 }), true);
  assert.equal(await test("complete", duplicateJob.jobId, { token: duplicateClaim.leaseToken }), true);
  assert.equal((await (await req(duplicateJob.statusUrl)).json()).snapshotId, firstStatus.snapshotId);
  const olderResponse = await submit(run.runId, "snapshot-older");
  const olderJob = await olderResponse.json();
  await patch(olderJob.jobId, { asOfMs: firstClaim.asOfMs - 1 });
  const olderClaim = await test("claim", olderJob.jobId);
  assert.equal(await test("watermark", olderJob.jobId, { token: olderClaim.leaseToken, value: 0 }), true);
  assert.equal(await test("complete", olderJob.jobId, { token: olderClaim.leaseToken }), true);
  assert.deepEqual(await (await req(latestPath)).json(), firstSnapshot);
  const makeOrdered = async (key, cutoff, watermark, phase = "interim") => {
    const job = await (await submit(run.runId, key)).json();
    await patch(job.jobId, { asOfMs: cutoff, phase });
    const claim = await test("claim", job.jobId);
    assert.equal(await test("watermark", job.jobId, { token: claim.leaseToken, value: watermark }), true);
    assert.equal(await test("complete", job.jobId, { token: claim.leaseToken }), true);
    return (await (await req(job.statusUrl)).json()).snapshotId;
  };
  const greaterWatermark = await makeOrdered("snapshot-watermark", firstClaim.asOfMs, 2);
  assert.equal((await (await req(latestPath)).json()).snapshotId, greaterWatermark);
  await makeOrdered("snapshot-older-cutoff", firstClaim.asOfMs - 1, 99);
  assert.equal((await (await req(latestPath)).json()).snapshotId, greaterWatermark);
  const greaterCutoff = await makeOrdered("snapshot-cutoff", firstClaim.asOfMs + 1, 0);
  assert.equal((await (await req(latestPath)).json()).snapshotId, greaterCutoff);
  const finalResponse = await submit(run.runId, "snapshot-final");
  const finalJob = await finalResponse.json();
  await patch(finalJob.jobId, { asOfMs: firstClaim.asOfMs + 1, phase: "final" });
  const finalClaim = await test("claim", finalJob.jobId);
  assert.equal(await test("watermark", finalJob.jobId, { token: finalClaim.leaseToken, value: 0 }), true);
  assert.equal(await test("complete", finalJob.jobId, { token: finalClaim.leaseToken }), true);
  const originalFinal = await (await req(latestPath)).json();
  assert.equal(originalFinal.phase, "final");
  assert.notEqual(originalFinal.snapshotId, greaterCutoff);
  assert.equal(originalFinal.asOfMs, firstClaim.asOfMs + 1);
  assert.equal(originalFinal.factWatermark, 0);
  assert.equal((await query("SELECT id FROM report_snapshots WHERE id = '" + greaterCutoff + "'")).length, 1);
  // Simulate snapshots from previous and future deployments at identical final inputs.
  const oldEngineId = originalFinal.snapshotId;
  await query("UPDATE report_snapshots SET identity = json_set(identity, '$[2]', 'descriptive-v1'), record = json_set(record, '$.engineVersion', 'descriptive-v1') WHERE id = '" + oldEngineId + "'");
  const refreshedId = await makeOrdered("engine-refresh", originalFinal.asOfMs, originalFinal.factWatermark, "final");
  assert.notEqual(refreshedId, oldEngineId);
  const refreshed = await (await req(latestPath)).json();
  assert.equal(refreshed.engineVersion, "binary-inference-v1");
  assert.equal(refreshed.snapshotId, refreshedId);
  assert.equal((await query("SELECT id FROM report_snapshots WHERE id = '" + oldEngineId + "'")).length, 1);
  await query("INSERT INTO report_snapshots(id, identity, record) SELECT 'future-engine', json_set(identity, '$[2]', 'binary-inference-v2'), json_set(record, '$.engineVersion', 'binary-inference-v2', '$.snapshotId', 'future-engine') FROM report_snapshots WHERE id = '" + refreshedId + "'");
  await query("UPDATE report_latest SET snapshot_id = 'future-engine' WHERE run_id = '" + run.runId + "'");
  assert.equal(await makeOrdered("engine-rollback", originalFinal.asOfMs, originalFinal.factWatermark, "final"), refreshedId);
  assert.equal((await (await req(latestPath)).json()).snapshotId, "future-engine");
  await stop();
  env.CFLAG_ENVIRONMENT = "foreign";
  await start();
  assert.equal((await req(latestPath)).status, 404);
  assert.equal((await req(firstJob.statusUrl)).status, 404);
  await stop();
  env.CFLAG_ENVIRONMENT = "local";
  await start();
  assert.equal((await (await req(latestPath)).json()).phase, "final");
  // Recreate the #16 catalog shape and verify startup migrates completed jobs once.
  await query("DELETE FROM report_latest");
  await query("DELETE FROM report_snapshots");
  await query("DELETE FROM report_migrations");
  await query("UPDATE report_jobs SET record = json_remove(record, '$.snapshotId') WHERE json_extract(record, '$.state') = 'complete'");
  await query(`WITH RECURSIVE numbers(n) AS (
    SELECT 0 UNION ALL SELECT n + 1 FROM numbers WHERE n < 109
  )
  INSERT INTO report_jobs(id, record)
  SELECT printf('!legacy-%03d', n), json_set(record, '$.jobId', printf('!legacy-%03d', n), '$.asOfMs', n)
  FROM numbers CROSS JOIN report_jobs WHERE id = '${firstJob.jobId}' `);
  await query("CREATE TRIGGER interrupt_legacy_batch BEFORE UPDATE ON report_jobs WHEN NEW.id = '!legacy-070' BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END");
  await stop(); await start();

  const until = async (condition) => {
    const deadline = performance.now() + 20000;
    do {
      if (await condition()) return;
      await delay(100);
    } while (performance.now() < deadline);
    assert.fail("Timed out waiting for report migration");
  };
  const migratedLegacyCount = async () => (await query("SELECT count(*) FROM report_jobs WHERE id LIKE '!legacy-%' AND json_extract(record, '$.snapshotId') IS NOT NULL"))[0][0];
  const firstBatchCursor = () => query("SELECT last_id FROM report_migration_progress");
  await until(async () => (await firstBatchCursor()).length === 1);
  assert.deepEqual(await firstBatchCursor(), [["!legacy-049"]]);
  assert.equal(await migratedLegacyCount(), 50);
  assert.equal((await req("/v1/runs/" + run.runId)).status, 200);
  assert.equal((await req(latestPath)).status, 503);
  await stop(); await start();
  assert.deepEqual(await firstBatchCursor(), [["!legacy-049"]]);
  assert.equal(await migratedLegacyCount(), 50);
  await query("DROP TRIGGER interrupt_legacy_batch");
  await until(async () => (await query("SELECT name FROM report_migrations")).length === 1);
  assert.deepEqual(await firstBatchCursor(), []);
  assert.equal(await migratedLegacyCount(), 110);
  const migrated = await (await req(firstJob.statusUrl)).json();
  assert.equal(migrated.state, "complete");
  assert(migrated.snapshotId);
  assert.equal((await (await req(latestPath)).json()).phase, "final");
  const migratedCount = (await query("SELECT id FROM report_snapshots")).length;
  await stop(); await start();
  assert.equal((await query("SELECT id FROM report_snapshots")).length, migratedCount);
  assert.equal((await (await req(firstJob.statusUrl)).json()).snapshotId, migrated.snapshotId);
  const rollbackResponse = await submit(run.runId, "snapshot-rollback");
  const rollbackJob = await rollbackResponse.json();
  const rollbackClaim = await test("claim", rollbackJob.jobId);
  assert.equal(await test("watermark", rollbackJob.jobId, { token: rollbackClaim.leaseToken, value: 77 }), true);
  const beforeRollback = await (await req(latestPath)).json();
  await query("CREATE TRIGGER reject_snapshot BEFORE UPDATE ON report_jobs WHEN json_extract(NEW.record, '$.state') = 'complete' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  const failedWrite = await fetch(`${base}/__poc/report-test`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "complete", id: rollbackJob.jobId, token: rollbackClaim.leaseToken }) });
  assert.equal(failedWrite.status, 500);
  assert.equal((await record(rollbackJob.jobId)).state, "running");
  assert.deepEqual(await (await req(latestPath)).json(), beforeRollback);
  assert.equal((await query("SELECT id FROM report_snapshots")).length, migratedCount);
  await query("DROP TRIGGER reject_snapshot");
  assert.equal(await test("complete", rollbackJob.jobId, { token: rollbackClaim.leaseToken }), true);
  const measuredResponse = await req("/v1/runs", "POST", { flagKey: "measured-run", startsAtMs: now - 900000, endsAtMs: now + 3600000, attributionMs: 60000, deliveryGraceMs: 1000, conversionEvent: "purchase" }, "measured");
  const measuredRun = await measuredResponse.json();
  assert.equal((await fetch(`${base}/__poc/setup-ledger`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: measuredRun.runId }) })).status, 200);
  const exposure = (id, subjectKey, arm, occurredAtMs) => ({ schemaVersion: 1, eventId: id, subjectKey, arm, occurredAtMs, policyRevision: 1, kind: "exposure" });
  const outcome = (id, subjectKey, occurredAtMs) => ({ schemaVersion: 1, eventId: id, subjectKey, occurredAtMs, policyRevision: 1, kind: "outcome", conversionEvent: "purchase" });
  const measuredEvents = [outcome("co", "c1", now - 119000), exposure("c1", "c1", "control", now - 120000), exposure("c2", "c2", "control", now - 120000), exposure("t1", "t1", "treatment", now - 120000), outcome("to1", "t1", now - 119000), exposure("t2", "t2", "treatment", now - 120000), outcome("to2", "t2", now - 119000), exposure("t3", "t3", "treatment", Date.now())];
  const measuredCapture = await fetch(`${base}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: measuredRun.runId, events: measuredEvents }) });
  assert.equal(measuredCapture.status, 200, await measuredCapture.clone().text());
  const measuredJob = await (await submit(measuredRun.runId, "measured-job", false)).json();
  for (let attempt = 0; attempt < 40; attempt++) {
    if ((await (await req(measuredJob.statusUrl)).json()).state === "complete") break;
    await delay(100);
  }
  const measured = await (await req(`/v1/runs/${measuredRun.runId}/reports/latest`)).json();
  assert.equal(measured.control.rate, 0.5);
  assert.equal(measured.treatment.rate, 1);
  assert.equal(measured.treatment.immature, 1);
  assert.equal(measured.absoluteLiftPercentagePoints, 50);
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
  const recoveryStart = performance.now();
  const recoveryMarker = crypto.randomUUID();
  await patch(recoveryJob.jobId, { leaseUntilMs: 0, testCorrelationMarker: recoveryMarker });
  await schedule(Math.floor(now / 900000) * 900000);
  const recovered = await record(recoveryJob.jobId);
  assert.equal(recovered.state, "complete");
  assert.equal(recovered.attempts, 2);
  assert.equal(recovered.watermark, 0);
  assert.equal(recovered.asOfMs, recoveryClaim.asOfMs);
  assert.equal(recovered.aggregate.control.assigned, 0);
  // Bind this specific persisted job to actual owner events, not any other
  // successful job that the same Cron tick may have processed.
  const recoveryEvents = output.split("\n").filter(line => /"event":"(?:report_fixture_binding|catalog_report|aggregate_completed|report_attempt)"/.test(line)).map(line => JSON.parse(line.slice(line.indexOf("{"))));
  function recoveredAttempt(events) {
    const unique = predicate => {
      const matches = events.filter(predicate);
      assert.equal(matches.length, 1, "expected one matching recovery record");
      return matches[0];
    };
    const binding = unique(e => e.event === "report_fixture_binding" && e.marker === recoveryMarker);
    const id = binding.correlation;
    assert.match(id, /^[0-9a-f-]{36}$/);
    unique(e => e.event === "catalog_report" && e.operation === "claim" && e.outcome === "accepted" &&
      e.correlation === id && e.claim_attempt === 2 && e.claim_watermark === recovered.watermark);
    unique(e => e.event === "aggregate_completed" && e.correlation === id && e.watermark === recovered.watermark);
    unique(e => e.event === "catalog_report" && e.operation === "complete" && e.outcome === "accepted" && e.correlation === id);
    unique(e => e.event === "report_attempt" && e.outcome === "completed" && e.correlation === id);
    return id;
  }
  const correlation = recoveredAttempt(recoveryEvents);
  const chain = recoveryEvents.filter(e => e.correlation === correlation);
  // Demand failure if a real record is lost or crossed with a different attempt.
  for (const step of chain.filter(e => e.event !== "catalog_report" || ["claim","complete"].includes(e.operation))) {
    const lost = recoveryEvents.filter(e => e !== step);
    assert.throws(() => recoveredAttempt(lost), /matching recovery record/);
    const crossed = lost.concat({...step, correlation:crypto.randomUUID()});
    assert.throws(() => recoveredAttempt(crossed), /matching recovery record/);
  }
  assert.throws(() => recoveredAttempt(recoveryEvents.concat(chain)), /matching recovery record/);
  assert.throws(() => recoveredAttempt(recoveryEvents.map(e =>
    e.correlation === correlation && e.operation === "claim" ? {...e, claim_attempt:1} : e)), /matching recovery record/);
  assert.throws(() => recoveredAttempt(recoveryEvents.map(e =>
    e.correlation === correlation && e.event === "aggregate_completed" ? {...e, watermark:1} : e)), /matching recovery record/);
  assert.doesNotMatch(JSON.stringify(recoveryEvents), new RegExp(`${run.runId}|${recoveryJob.jobId}|${recoveryClaim.leaseToken}`));

  // Lose the original caller's view of settlement. Its stale token must
  // not rewrite the recovered result, even across another scheduled tick.
  const afterSchedule = performance.now();
  let fenced = 0;
  for (const action of ["watermark", "failure", "complete"]) {
    const accepted = await test(action, recoveryJob.jobId, {token:recoveryClaim.leaseToken, value:0});
    assert.equal(accepted, false);
    fenced++;
  }
  await schedule(Math.floor(now / 900000) * 900000);
  assert.deepEqual(await record(recoveryJob.jobId), recovered);
  const duplicateMs = performance.now()-afterSchedule;
  await stop();
  await start();
  assert.deepEqual(await record(recoveryJob.jobId), recovered);
  // Local trigger admission only. Exercise a paused driver while the Worker
  // still answers its health route. No production scheduler control is implied.
  const heartbeat = async () => assert.equal((await fetch(base + "/__poc/smoke")).status, 200);
  const pausedJob = await (await submit(run.runId, "paused-driver")).json();
  const pending = await record(pausedJob.jobId);
  assert.equal(pending.state, "pending");
  async function pulse(ready) {
    await heartbeat();
    if (!ready) return "paused";
    await schedule(Math.floor(now / 900000) * 900000);
    return "admitted";
  }
  assert.equal(await pulse(false), "paused");
  assert.deepEqual(await record(pausedJob.jobId), pending);
  assert.equal(await pulse(true), "admitted");
  assert.equal((await record(pausedJob.jobId)).state, "complete");
  assert.deepEqual(await record(recoveryJob.jobId), recovered);
  console.log(JSON.stringify({ event:"fulcrum.local.report.recovery", trace:correlation, heartbeatWhilePaused:true, coldRead:true,
    attempts:recovered.attempts, staleRejected:fenced, watermarkPreserved:recovered.watermark === 0,
    recoveryMs:afterSchedule-recoveryStart, duplicateMs }));
  const fresh = await submit(run.runId, "fresh");
  const freshJob = await fresh.json();
  const slot = Math.floor(now / 900000) * 900000;
  await schedule(slot);
  assert.equal((await record(freshJob.jobId)).state, "complete");
  await schedule(slot);
  const jobs = (await query(`SELECT record FROM report_jobs WHERE dedupe_key = 'slot/${run.runId}/${run.revision}/${slot}' `)).map(row => JSON.parse(row[0]));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].attempts, 1);
  const measuredSlot = "slot/" + measuredRun.runId + "/" + measuredRun.revision + "/" + slot;
  assert.equal((await query("SELECT id FROM report_jobs WHERE dedupe_key = '" + measuredSlot + "'")).length, 1);
  const future = Math.ceil(run.finalizeAtMs / 900000) * 900000;
  await schedule(future);
  await schedule(future + 900000);
  const finalJobs = (await query(`SELECT record FROM report_jobs WHERE dedupe_key = 'final/${run.runId}/${run.revision}'`)).map(row => JSON.parse(row[0]));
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
  await delay(100);
  const events = output.split("\n").filter(line => line.includes('"event":"catalog_report"')).map(line => JSON.parse(line.slice(line.indexOf('{'))));
  assert.ok(events.some(event => event.operation === "claim" && event.outcome === "accepted"));
  assert.ok(events.some(event => event.operation === "complete" && event.outcome === "accepted"));
  assert.ok(events.some(event => event.outcome === "rejected"));
  assert.doesNotMatch(JSON.stringify(events), new RegExp(`${run.runId}|${firstJob.jobId}|${firstClaim.leaseToken}`));
  const correlated = output.split("\n").filter(line => /"event":"(?:catalog_report|aggregate_completed|report_attempt)"/.test(line)).map(line => JSON.parse(line.slice(line.indexOf("{"))));
  const completed = correlated.find(event => event.event === "report_attempt" && event.outcome === "completed" &&
    correlated.some(other => other.event === "catalog_report" && other.operation === "claim" && other.outcome === "accepted" && other.correlation === event.correlation) &&
    correlated.some(other => other.event === "aggregate_completed" && other.correlation === event.correlation) &&
    correlated.some(other => other.event === "catalog_report" && other.operation === "complete" && other.outcome === "accepted" && other.correlation === event.correlation));
  assert.ok(completed, "runner, Catalog and Facts must share an actual completed-attempt correlation");
  assert.match(completed.correlation, /^[0-9a-f-]{36}$/);
  assert.doesNotMatch(JSON.stringify(correlated), new RegExp(`${run.runId}|${firstJob.jobId}|${firstClaim.leaseToken}`));
  console.log("PASS durable jobs, per-run Cron deduplication, engine precedence, resumable migration, pinned inputs, retry limits, and redacted catalog events");
} catch (error) { console.error(output); throw error; }
finally { await stop(); await rm(root, { recursive: true, force: true }); }
