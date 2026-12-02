import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { RETENTION_MS } from "../packages/retention/index.ts";

const root = await mkdtemp(join(tmpdir(), "cflag-retention-"));
const base = "http://127.0.0.1:18832", appId = "0000000000000000000000000000cf34";
const statePath = join(root, "state"), checkpointPath = join(root, "pre-retirement-checkpoint"), evidencePath = join(root, "independent-deletion.json");
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com", audience = "fixture-audience";
const sign = subject => new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject(subject).setExpirationTime("1h").sign(privateKey);
const token = await sign("fixture-admin"), operator = await sign("fixture-operator");
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-admin"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_RETENTION_ENABLED: "0", FLAGSHIP_APP_ID: appId, FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18833", CFLAG_STATE_DIR: statePath, CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server, output = "", launch = 0;
const proxy = createServer(async (incoming, outgoing) => {
  try {
    const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
    const response = await fetch(base + incoming.url, { method: incoming.method, headers: { "content-type": "application/json" }, body: ["GET", "HEAD", "DELETE"].includes(incoming.method) ? undefined : Buffer.concat(chunks) });
    outgoing.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
  } catch { outgoing.writeHead(503).end(); }
});
await new Promise(resolve => proxy.listen(18833, "127.0.0.1", resolve));
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18832"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", chunk => output += chunk); server.stderr.on("data", chunk => output += chunk);
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw Error(`Server exited: ${output}`);
    try { if ((await fetch(`${base}/__ready`)).status === 404) return; } catch {}
    await delay(500);
  }
  throw Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise(resolve => server.once("exit", resolve)); process.kill(-server.pid, "SIGTERM"); await done;
}
async function req(path, method = "GET", body, key = "read", assertion = token, extra = {}) {
  return fetch(base + path, { method, headers: { "Cf-Access-Jwt-Assertion": assertion, "Idempotency-Key": key, "content-type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function checked(response, status = 200) { assert.equal(response.status, status, await response.clone().text()); return response.json(); }
const explorer = `${base}/cdn-cgi/local/explorer/api`;
async function query(namespace, object, sql) {
  const response = await fetch(`${explorer}/workers/durable_objects/namespaces/${namespace}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: object, queries: [{ sql }] }) });
  return (await checked(response)).result[0].rows;
}
const catalog = sql => query("cflag-api-ExperimentCatalog", "catalog/cflag/local", sql);
const facts = (id, sql) => query("cflag-api-ExperimentFacts", `facts/cflag/local/${id}`, sql);
const ops = sql => query("cflag-fixture-FixtureOperations", "cflag/local", sql);
async function draft(flagKey, start, end) {
  const run = await checked(await req("/v1/runs", "POST", { flagKey, startsAtMs: start, endsAtMs: end, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" }, `draft-${flagKey}`), 201);
  return checked(await req(`/v1/runs/${run.runId}/publish`, "POST", { expectedRevision: run.revision }, `publish-${flagKey}`));
}
async function capture(run, fact, time) {
  return fetch(`${base}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId, events: [fact], testReceiptTime: time }) });
}
async function submit(run, key, lost = false) {
  return checked(await req(`/v1/runs/${run.runId}/report-jobs`, "POST", {}, key, token, lost ? { "X-Cflag-Test-Fault": "lost-kickoff" } : {}), 202);
}
async function complete(job) {
  for (let i = 0; i < 200; i++) {
    const state = await checked(await req(job.statusUrl));
    if (state.state === "complete") return state;
    assert.notEqual(state.state, "failed"); await delay(100);
  }
  throw Error("Report did not complete");
}
const attest = { externalCleanupComplete: true, ingressQuiesced: true, noOutstandingObligations: true };
async function retire(run, body = attest, assertion = token) { return req(`/v1/runs/${run.runId}/retention`, "POST", body, "retire", assertion); }
const fixtureRun = run => JSON.stringify({ flagKey: run.flagKey, runId: run.runId, policyRevision: run.revision, startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs, coveragePct: run.coveragePct, conversionEvent: run.conversionEvent, project: run.project, environment: run.environment });
const experience = input => fetch(`${base}/__managed/experience`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });

try {
  await start();
  const now = Date.now();
  const old = await draft("retention-old", now - 11 * 86400000, now - 10 * 86400000);
  const active = await draft("retention-active", now - 60000, now + 3600000);
  const oldFact = { schemaVersion: 1, eventId: "old-event", kind: "exposure", subjectKey: "old-subject", policyRevision: old.revision, occurredAtMs: old.startsAtMs + 1000, arm: "control" };
  const activeFact = { ...oldFact, eventId: "active-event", subjectKey: "active-subject", policyRevision: active.revision, occurredAtMs: active.startsAtMs + 1000 };
  const oldReceipt = await checked(await capture(old, oldFact, old.finalizeAtMs - 1));
  const activeReceipt = await checked(await capture(active, activeFact));
  const oldRetry = await checked(await capture(old, oldFact, old.finalizeAtMs - 1));
  assert.equal(oldRetry.duplicates, 1); assert.deepEqual(oldRetry.receipts, oldReceipt.receipts);
  const oldJob = await submit(old, "old-final"); await complete(oldJob);
  const oldSnapshot = await checked(await req(`/v1/runs/${old.runId}/reports/latest`)); assert.equal(oldSnapshot.phase, "final");
  assert.equal((await req(`/v1/runs/${old.runId}/retention-verification`, "POST", { snapshotId: oldSnapshot.snapshotId })).status, 404);
  const activeJob = await submit(active, "active-report"); await complete(activeJob);
  const activeSnapshot = await checked(await req(`/v1/runs/${active.runId}/reports/latest`));
  const activeFacts = await facts(active.runId, "SELECT * FROM facts ORDER BY seq");
  const pending = await submit(old, "pending-old", true);
  assert.equal((await checked(await req(pending.statusUrl))).state, "pending");
  await stop(); env.CFLAG_MANAGED_RUN = fixtureRun(old); await start();
  const delayedInput = { operationId: "retired-delayed-experience", userId: "synthetic-retired-subject" };
  const delayedBefore = await checked(await experience(delayedInput));
  assert.equal(delayedBefore.record.runId, old.runId);
  assert.equal(delayedBefore.receipt, null);
  await stop(); env.CFLAG_MANAGED_RUN = fixtureRun(active); env.CFLAG_AUTHORITY_ENABLED = "1"; env.CFLAG_AUTHORITY_BOOTSTRAP = "fixture-admin"; env.CFLAG_RETENTION_ENABLED = "1"; await start();
  assert.deepEqual(await checked(await experience(delayedInput)), delayedBefore);
  assert.equal((await req("/v1/authority/grants", "PUT", { actor: "fixture-operator", roles: ["operator"] }, "operator-grant")).status, 200);
  assert.equal((await req(`/v1/runs/${old.runId}/retention-verification`, "POST", { snapshotId: oldSnapshot.snapshotId }, "v", operator)).status, 403);
  assert.equal((await req(`/v1/runs/${active.runId}/retention-verification`, "POST", { snapshotId: activeSnapshot.snapshotId })).status, 409);
  assert.equal((await req(`/v1/runs/${old.runId}/retention-verification`, "POST", { snapshotId: "stale" })).status, 409);
  const verified = await checked(await req(`/v1/runs/${old.runId}/retention-verification`, "POST", { snapshotId: oldSnapshot.snapshotId }));
  assert.equal((await checked(await req(`/v1/runs/${old.runId}/retention-verification`, "POST", { snapshotId: oldSnapshot.snapshotId }))).verifiedAtMs, verified.verifiedAtMs);
  assert.equal((await retire(old, attest, operator)).status, 403);
  assert.equal((await retire(old, { ...attest, externalCleanupComplete: false })).status, 400);
  assert.equal((await (await retire(old)).json()).reason, "retention_window_open");
  await catalog(`UPDATE retention_verifications SET verified_at = ${Date.now() - RETENTION_MS - 1000} WHERE run_id = '${old.runId}'`);
  const eligibleRetry = await checked(await capture(old, oldFact, old.finalizeAtMs - 1));
  assert.equal(eligibleRetry.duplicates, 1); assert.deepEqual(eligibleRetry.receipts, oldReceipt.receipts);
  assert.equal((await (await retire(old)).json()).reason, "pending_reports");
  const scheduled = await checked(await fetch(`${explorer}/local/scheduled?worker=cflag-report`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cron: "*/15 * * * *", scheduled_time: Date.now() }) }));
  assert.equal(scheduled.result.outcome, "ok"); await complete(pending);
  await catalog(`INSERT INTO authority_audit(actor,action,subject,detail,at_ms) VALUES ('fixture-admin','approve-publish','${old.runId}','old',1),('fixture-admin','approve-publish','${active.runId}','active',1)`);
  await catalog(`INSERT INTO publish_approvals(id,run_id,revision,digest,app_id,approver,grant_version) VALUES ('retention-approval','${old.runId}',1,'d','a','fixture-admin',1)`);
  await catalog("INSERT INTO api_idempotency(actor,action,request_key,digest,response) VALUES ('fixture-admin','approve-publish','retention-approval','d','retention-approval')");
  await stop(); await cp(statePath, checkpointPath, { recursive: true }); await start();
  // Use synthetic operations: the legacy null event has no reliable run attribution.
  assert.equal(await checked(await fetch(`${base}/__poc/retire-test`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ store: "inspect", runId: old.runId, project: "cflag", environment: "local" }) })), false);
  await ops(`INSERT INTO operations(id,digest,record,effect) VALUES ('old-op','a','${JSON.stringify({ kind: "experience", runId: old.runId })}',1)`);
  await ops(`INSERT INTO operations(id,digest,record,effect) VALUES ('active-op','b','${JSON.stringify({ kind: "experience", runId: active.runId })}',1)`);
  await ops(`INSERT INTO operations(id,digest,record,effect) VALUES ('unknown-op','c','{"kind":"conversion","eventId":null}',1)`);
  // Remove only the isolated old flag before attesting external cleanup.
  const removed = await fetch(`${explorer}/flagship/apps/${appId}/flags/${old.flagKey}`, { method: "DELETE" }); assert(removed.ok, await removed.text());
  const held = await retire(old); assert.equal(held.status, 409); assert.equal((await held.json()).reason, "unassigned_operations");
  assert.equal((await req(`/v1/runs/${old.runId}`)).status, 404);
  assert.equal((await facts(old.runId, "SELECT * FROM facts")).length, 1);
  assert.equal((await capture(old, oldFact, old.finalizeAtMs - 1)).status, 404);
  await stop(); await start();
  assert.equal((await (await retire(old)).json()).reason, "unassigned_operations");
  await ops("DELETE FROM operations WHERE id = 'unknown-op'");
  assert.deepEqual(await checked(await retire(old)), { status: "retired" });
  assert.deepEqual(await checked(await retire(old)), { status: "retired" });
  const deletionEvidence = await checked(await req(`/v1/runs/${old.runId}/retention`));
  assert.equal(deletionEvidence.state, "retired");
  await writeFile(evidencePath, JSON.stringify(deletionEvidence), { mode: 0o600 });
  assert.equal((await facts(old.runId, "SELECT * FROM facts")).length, 0);
  assert.equal((await ops("SELECT id FROM operations WHERE id='old-op'")).length, 0);
  assert.equal((await ops("SELECT id FROM operations WHERE id='retired-delayed-experience'")).length, 0);
  assert.equal((await ops("SELECT id FROM operations WHERE id='active-op'")).length, 1);
  assert.equal((await experience(delayedInput)).status, 409);
  assert.equal((await experience({ ...delayedInput, runId: old.runId })).status, 409);
  const scopedBaseline = await checked(await experience({ operationId: "new-scoped-baseline", runId: active.runId }));
  assert.equal(scopedBaseline.record.runId, active.runId);
  assert.equal(scopedBaseline.record.decision.reason, "missing_identity");
  assert.equal(scopedBaseline.receipt, null);
  assert.equal((await req(oldJob.statusUrl)).status, 404);
  assert.equal((await req(`/v1/runs/${old.runId}/reports/latest`)).status, 404);
  assert.equal((await capture(old, oldFact, old.finalizeAtMs - 1)).status, 404);
  assert.deepEqual(await facts(active.runId, "SELECT * FROM facts ORDER BY seq"), activeFacts);
  assert.deepEqual(await checked(await req(`/v1/runs/${active.runId}/reports/latest`)), activeSnapshot);
  assert.deepEqual((await checked(await capture(active, activeFact))).receipts, activeReceipt.receipts);
  assert.equal((await checked(await capture(active, activeFact))).duplicates, 1);
  const analysis = await checked(await fetch(`${base}/__poc/managed-aggregate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: active.runId, asOfMs: activeSnapshot.asOfMs, maxSequence: activeSnapshot.factWatermark }) }));
  assert.deepEqual(analysis.aggregate, activeSnapshot.aggregate);
  assert.equal((await catalog(`SELECT run_id FROM retention_tombstones WHERE run_id = '${old.runId}'`)).length, 1);
  assert.equal((await catalog(`SELECT run_id FROM retention_intents WHERE run_id = '${old.runId}'`)).length, 0);
  assert.equal((await catalog(`SELECT id FROM authority_audit WHERE subject = '${old.runId}'`)).length, 0);
  assert.equal((await catalog(`SELECT id FROM authority_audit WHERE subject = '${active.runId}'`)).length, 1);
  for (const table of ["publish_intents", "publish_audit", "admin_audit", "publish_approvals", "lifecycle_approvals", "control_approvals", "control_history", "report_latest"]) {
    assert.equal((await catalog(`SELECT * FROM ${table} WHERE run_id = '${old.runId}'`)).length, 0, table);
  }
  for (const table of ["report_jobs", "report_snapshots"]) assert.equal((await catalog(`SELECT * FROM ${table} WHERE json_extract(record,'$.runId') = '${old.runId}'`)).length, 0, table);
  assert.equal((await catalog(`SELECT * FROM api_idempotency WHERE instr(response,'${old.runId}') > 0 OR instr(digest,'${old.runId}') > 0 OR response = 'retention-approval'`)).length, 0);
  assert.equal((await fetch(`${explorer}/flagship/apps/${appId}/flags/${active.flagKey}`)).status, 200);
  assert.equal(oldReceipt.inserted, 1);
  // A pre-deletion checkpoint can reintroduce data: quarantine it and reconcile against independent deletion evidence.
  await stop(); await rm(statePath, { recursive: true }); await cp(checkpointPath, statePath, { recursive: true }); await start();
  const independent = JSON.parse(await readFile(evidencePath, "utf8"));
  assert.equal(independent.runId, old.runId); assert.equal(independent.state, "retired");
  assert.equal((await facts(old.runId, "SELECT * FROM facts")).length, 1);
  assert.equal((await req(`/v1/runs/${old.runId}/retention`)).status, 404);
  // The restored local Flagship fixture was checkpointed with the old key; remove it before reapplying retirement.
  const reRemoved = await fetch(`${explorer}/flagship/apps/${appId}/flags/${old.flagKey}`, { method: "DELETE" }); assert(reRemoved.ok, await reRemoved.text());
  assert.deepEqual(await checked(await retire(old)), { status: "retired" });
  assert.equal((await facts(old.runId, "SELECT * FROM facts")).length, 0);
  assert.deepEqual(await facts(active.runId, "SELECT * FROM facts ORDER BY seq"), activeFacts);
  assert.deepEqual(await checked(await req(`/v1/runs/${active.runId}/reports/latest`)), activeSnapshot);
  console.log("PASS mixed-age retention, authorization, holds, restart, retry boundaries, reanalysis, restore reconciliation and adjacent-run isolation");
} catch (error) { console.error(output); throw error; }
finally { await stop(); await new Promise(resolve => proxy.close(resolve)); await rm(root, { recursive: true, force: true }); }
