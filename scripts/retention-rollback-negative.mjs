import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { RETENTION_MS } from "../packages/retention/index.ts";

// Use a disposable prior source and local state for the rollback check.
const candidateProject = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const servingProject = process.env.CFLAG_RETIRE_ROLLBACK_SERVING;
if (!servingProject || realpathSync(servingProject) === realpathSync(candidateProject)) throw new Error("Set CFLAG_RETIRE_ROLLBACK_SERVING to the separate assembled older source");
const mode = process.env.CFLAG_RETIRE_ROLLBACK_MODE ?? "legacy";
if (!["legacy", "prior"].includes(mode)) throw new Error("Invalid rollback check mode");
const candidateRevision = "76db3d0c5c5d3baaa9524cc169b8c6ca7907b99cad8676341b1d50ddcf39de39";
const baseRevision = mode === "prior" ? "8905094bd464f66f7ab1137cca1facc878acf9d29393c5858b9f78c205867dfa" : "cc9daabc2842d508b19a2a7fcd5ea6d844da3898ffdf6673786d44b857425321";
const fixtureRevision = mode === "prior" ? baseRevision : "7bb39af30068c1e1088846f3bc131cf650206a2446af9fde2eb0cee71c1818d4";
const fixtureFiles = ["packages/sdk/index.ts", "workers/fixture/index.ts", "workers/fixture/managed.ts", "workers/fixture/pilot.ts"];
const baseFiles = ["cloudflare.config.ts", "vite.config.ts", "scripts/dev.mjs", "workers/api/index.ts", "workers/api/facts.ts", "workers/report/index.ts", "package-lock.json"];
const git = (...args) => execFileSync("git", ["-C", candidateProject, ...args], { stdio: ["ignore", "pipe", "pipe"] });
const runtimePaths = ["workers", "packages", "cloudflare.config.ts", "vite.config.ts", "package-lock.json", "scripts/dev.mjs"];
git("diff", "--quiet", candidateRevision, "--", ...runtimePaths);
git("diff", "--cached", "--quiet", "--", ...runtimePaths);
for (const path of [...baseFiles, ...fixtureFiles]) {
  const revision = fixtureFiles.includes(path) ? fixtureRevision : baseRevision;
  assert(readFileSync(join(servingProject, path)).equals(git("show", `${revision}:${path}`)), `Unexpected older source: ${path}`);
}
const root = await mkdtemp(join(tmpdir(), "cflag-retention-"));
const base = "http://127.0.0.1:18832", appId = "0000000000000000000000000000cf34";
const statePath = join(root, "state");
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com", audience = "fixture-audience";
const sign = subject => new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject(subject).setExpirationTime("1h").sign(privateKey);
const token = await sign("fixture-admin"), operator = await sign("fixture-operator");
const inheritedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CFLAG_|FLAGSHIP_|ACCESS_|CLOUDFLARE_|CF_API_)/.test(key)));
const env = { ...inheritedEnv, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-admin"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_RETENTION_ENABLED: "0", FLAGSHIP_APP_ID: appId, FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18833", CFLAG_STATE_DIR: statePath, CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server, output = "", launch = 0;
let runtimeProject = candidateProject;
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
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18832"], { cwd: runtimeProject, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
  await stop(); await start();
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
  assert.equal((await facts(old.runId, "SELECT * FROM facts")).length, 0);
  assert.equal((await ops("SELECT id FROM operations WHERE id='old-op'")).length, 0);
  assert.equal((await ops("SELECT id FROM operations WHERE id='retired-delayed-experience'")).length, 0);
  assert.equal((await ops("SELECT id FROM operations WHERE id='active-op'")).length, 1);
  assert.equal((await experience(delayedInput)).status, 409);
  assert.equal((await experience({ ...delayedInput, runId: old.runId })).status, 409);
  // Deliberately roll disposable local state back to the assembled older source.
  await stop(); runtimeProject = servingProject; await start();
  const rollbackRetry = await experience(delayedInput);
  if (mode === "legacy") {
    assert.equal(rollbackRetry.status, 200, "older fixture should reproduce the post-retirement fence failure");
    const rollbackResult = await rollbackRetry.json();
    assert.equal(JSON.parse(rollbackResult.record.eventId)[1], active.runId);
    assert.equal(rollbackResult.receipt?.inserted, 1);
    assert.equal((await ops("SELECT id FROM operations WHERE id='retired-delayed-experience'")).length, 1);
    console.log("PASS negative test: older source reproduced the post-retirement retry fence violation");
  } else {
    assert.equal(rollbackRetry.status, 409);
    assert.equal((await experience({ ...delayedInput, runId: old.runId })).status, 409);
    assert.equal((await ops("SELECT id FROM operations WHERE id='retired-delayed-experience'")).length, 0);
    assert.deepEqual(await facts(active.runId, "SELECT * FROM facts ORDER BY seq"), activeFacts);
    const replay = await checked(await capture(active, activeFact));
    assert.equal(replay.duplicates, 1);
    assert.deepEqual(replay.receipts, activeReceipt.receipts);
    assert.deepEqual(await checked(await req(`/v1/runs/${active.runId}/reports/latest`)), activeSnapshot);
    assert.equal((await req(`/v1/runs/${old.runId}`)).status, 404);
    assert.equal((await facts(old.runId, "SELECT * FROM facts")).length, 0);
    console.log("PASS: prior source preserved the retirement fence and active-run evidence in local rollback");
  }
} catch (error) { console.error(output); throw error; }
finally { await stop(); await new Promise(resolve => proxy.close(resolve)); await rm(root, { recursive: true, force: true }); }
