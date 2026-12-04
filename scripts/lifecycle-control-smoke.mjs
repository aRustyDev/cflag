import { createServer } from "node:http";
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
const base = "http://127.0.0.1:18804";
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_AUTHORITY_ENABLED: "1", CFLAG_AUTHORITY_BOOTSTRAP: "fixture-operator", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", FLAGSHIP_APP_ID: "0000000000000000000000000000cf10", FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18805", CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server;
let output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18804"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
const appId = env.FLAGSHIP_APP_ID;
const explorer = `${base}/cdn-cgi/local/explorer/api`;
let loseCreate = false;
let failRead = false;
let holdCreate = false;
let heldResolve;
let createObserved;
let onCreateObserved;
let expectedRun;
let proxyCreates = 0;
let failUpdate = false;
let delayObservation = false;
let staleObservation;
const proxy = createServer(async (incoming, outgoing) => {
  try {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    if (incoming.method === "PUT" && failUpdate) { failUpdate = false; outgoing.writeHead(503).end(); return; }
    if (incoming.method === "GET" && staleObservation) {
      const stale = staleObservation;
      staleObservation = undefined;
      outgoing.writeHead(200, { "content-type": "application/json" }).end(stale);
      return;
    }
    if (incoming.method === "GET" && failRead) {
      failRead = false;
      outgoing.writeHead(503).end();
      return;
    }
    if (incoming.method === "POST" && expectedRun) {
      const intents = await query("cflag-api-ExperimentCatalog", "catalog/cflag/local", `SELECT run_id FROM publish_intents WHERE run_id = '${expectedRun.runId}'`);
      const audit = await query("cflag-api-ExperimentCatalog", "catalog/cflag/local", `SELECT state FROM publish_audit WHERE run_id = '${expectedRun.runId}'`);
      const objects = await (await fetch(`${explorer}/workers/durable_objects/namespaces/cflag-api-ExperimentFacts/objects`)).json();
      assert.equal(intents.length, 1);
      assert(audit.length > 0);
      const current = await (await req(`/v1/runs/${expectedRun.runId}`)).json();
      assert.equal(current.ledgerInitialized, true);
      assert.equal(current.publicationState, "publishing");
      assert(objects.result.length > 0);
      const ledger = await query("cflag-api-ExperimentFacts", `facts/cflag/local/${expectedRun.runId}`, "SELECT contract FROM run_contract");
      assert.equal(ledger.length, 1);
      expectedRun = undefined;
    }
    if (incoming.method === "POST") proxyCreates++;
    if (incoming.method === "PUT" && delayObservation) {
      staleObservation = await (await fetch(base + incoming.url)).text();
      delayObservation = false;
    }
    const response = await fetch(base + incoming.url, { method: incoming.method, headers: { "content-type": "application/json" }, body: ["POST", "PUT"].includes(incoming.method) ? Buffer.concat(chunks) : undefined });
    const body = await response.text();
    if (incoming.method === "POST" && loseCreate) {
      loseCreate = false;
      failRead = true;
      outgoing.writeHead(503).end();
      return;
    }
    if (incoming.method === "POST" && holdCreate) {
      holdCreate = false;
      onCreateObserved();
      await new Promise((resolve) => heldResolve = resolve);
    }
    outgoing.writeHead(response.status, { "content-type": "application/json" }).end(body);
  } catch (error) { outgoing.writeHead(500).end(String(error)); }
});
await new Promise((resolve) => proxy.listen(18805, "127.0.0.1", resolve));
async function draft(flagKey, startsAtMs = Date.now() + 600000) {
  const response = await req("/v1/runs", "POST", { flagKey, startsAtMs, endsAtMs: startsAtMs + 600000, conversionEvent: "purchase" }, `draft-${flagKey}`);
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}
async function publish(run, key = `publish-${run.flagKey}`, revision = 1) {
  return req(`/v1/runs/${run.runId}/publish`, "POST", { expectedRevision: revision }, key);
}
async function query(namespace, object, sql) {
  const response = await fetch(`${explorer}/workers/durable_objects/namespaces/${namespace}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: object, queries: [{ sql }] }) });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result[0].rows;
}
const approver = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-approver").setExpirationTime("1h").sign(privateKey);
const executor = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-executor").setExpirationTime("1h").sign(privateKey);
let grantSequence = 0;
let approvalSequence = 0;
const grant = async (actor, roles) => req("/v1/authority/grants", "PUT", { actor, roles }, `grant-${grantSequence++}`, token);
const approve = async (run, assertion = approver) => req(`/v1/runs/${run.runId}/approvals`, "POST", { expectedRevision: run.revision }, `approve-${approvalSequence++}`, assertion);
const execute = async (run, approvalId, key = "execute", assertion = executor) => req(`/v1/runs/${run.runId}/publish`, "POST", { expectedRevision: run.revision, approvalId }, key, assertion);
try {
  await start();
  assert.equal((await grant("fixture-approver", ["approver"])).status, 200);
  assert.equal((await grant("fixture-executor", ["operator"])).status, 200);
  const now = Date.now();
  const created = await req("/v1/runs", "POST", { flagKey: "lifecycle-control", startsAtMs: now - 1000, endsAtMs: now + 600000, conversionEvent: "purchase" }, "lifecycle-draft", executor);
  assert.equal(created.status, 201, await created.clone().text());
  const run = await created.json();
  const publicationApproval = await (await approve(run)).json();
  assert.equal((await execute(run, publicationApproval.approvalId)).status, 200);
  const approval = (action, revision, key, assertion = approver) => req(`/v1/runs/${run.runId}/lifecycle-approvals`, "POST", { action, expectedLifecycleRevision: revision }, key, assertion);
  const control = (action, revision, approvalId, key, assertion = executor) => req(`/v1/runs/${run.runId}/lifecycle`, "POST", { action, expectedLifecycleRevision: revision, approvalId }, key, assertion);
  const capture = async (events) => (await fetch(`${base}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId, events }) })).json();
  const exposure = (eventId, subjectKey, occurredAtMs) => ({ schemaVersion: 1, eventId, occurredAtMs, kind: "exposure", subjectKey, policyRevision: 1, arm: "control" });
  const outcome = (eventId, occurredAtMs) => ({ schemaVersion: 1, eventId, occurredAtMs, kind: "outcome", subjectKey: "existing", policyRevision: 1, conversionEvent: "purchase" });
  const old = exposure("old", "existing", now);
  const oldReceipt = await capture([old]);
  assert.equal(oldReceipt.inserted, 1);
  const report = await req(`/v1/runs/${run.runId}/report-jobs`, "POST", {}, "before-control", executor);
  assert.equal(report.status, 202);
  const statusUrl = (await report.json()).statusUrl;
  for (let attempt = 0; attempt < 60; attempt++) {
    const job = await (await req(statusUrl, "GET", undefined, "status", executor)).json();
    if (job.state === "complete") break;
    assert.notEqual(job.state, "failed");
    await delay(250);
  }
  const snapshot = await (await req(`/v1/runs/${run.runId}/reports/latest`, "GET", undefined, "latest", executor)).json();
  assert(snapshot.snapshotId || snapshot.identity || snapshot.runId, JSON.stringify(snapshot));
  assert.equal((await approval("pause", 1, "service-approval", executor)).status, 403);
  const stale = await (await approval("pause", 1, "stale")).json();
  assert.equal((await grant("fixture-approver", [])).status, 200);
  assert.equal((await control("pause", 1, stale.approvalId, "stale-pause")).status, 403);
  assert.equal((await grant("fixture-approver", ["approver"])).status, 200);
  assert.equal((await control("pause", 1, stale.approvalId, "stale-pause")).status, 403);
  let pause = await (await approval("pause", 1, "approve-pause")).json();
  const conflicting = await (await approval("stop", 1, "approve-conflict")).json();
  failUpdate = true;
  assert.equal((await control("pause", 1, pause.approvalId, "pause")).status, 503);
  assert.equal((await control("stop", 1, conflicting.approvalId, "conflict")).status, 409);
  assert.equal((await capture([exposure("held", "new", Date.now())])).reason, "enrollment_held");
  assert.equal((await grant("fixture-approver", [])).status, 200);
  assert.equal((await grant("fixture-approver", ["approver"])).status, 200);
  assert.equal((await control("pause", 1, pause.approvalId, "pause")).status, 403);
  pause = await (await approval("pause", 1, "reauthorize-pause")).json();
  delayObservation = true;
  assert.equal((await control("pause", 1, pause.approvalId, "pause-recovered")).status, 503);
  assert.equal((await capture([exposure("delayed-observation-held", "unseen", Date.now())])).reason, "enrollment_held");
  assert.equal((await control("stop", 1, conflicting.approvalId, "conflict")).status, 403);
  const pauseResponse = await control("pause", 1, pause.approvalId, "pause-recovered");
  assert.equal(pauseResponse.status, 200, await pauseResponse.clone().text());
  const paused = await pauseResponse.json();
  assert.equal(paused.lifecycle.state, "paused");
  assert.deepEqual(await (await control("pause", 1, pause.approvalId, "pause-recovered")).json(), paused);
  const boundary = paused.lifecycle.boundaryMs;
  const delayed = exposure("during", "new", boundary);
  assert.equal((await capture([delayed])).reason, "enrollment_held");
  assert.equal((await capture([exposure("pending", "pending", boundary - 1)])).inserted, 1);
  assert.deepEqual((await capture([old])).receipts, oldReceipt.receipts);
  assert.equal((await capture([outcome("during-pause", boundary)])).inserted, 1);
  assert.equal((await approval("resume", 1, "stale-resume")).status, 409);
  const resume = await (await approval("resume", 2, "approve-resume")).json();
  const flagUrl = `${explorer}/flagship/apps/${appId}/flags/${run.flagKey}`;
  const flag = (await (await fetch(flagUrl)).json()).result;
  const changed = structuredClone(flag);
  changed.rules[0].rollout.percentage -= 1;
  const putFlag = value => fetch(flagUrl, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  assert.equal((await putFlag(changed)).status, 200);
  assert.equal((await control("resume", 2, resume.approvalId, "resume")).status, 503);
  assert.equal((await capture([exposure("policy-drift-held", "another", Date.now())])).reason, "enrollment_held");
  assert.equal((await putFlag(flag)).status, 200);
  const resumedResponse = await control("resume", 2, resume.approvalId, "resume");
  assert.equal(resumedResponse.status, 200, await resumedResponse.clone().text());
  const resumed = await resumedResponse.json();
  assert.equal(resumed.lifecycle.state, "active");
  assert.equal((await capture([delayed])).reason, "enrollment_held");
  assert.equal((await capture([exposure("after-resume", "new", resumed.lifecycle.boundaryMs)])).inserted, 1);
  const stopApproval = await (await approval("stop", 3, "approve-stop")).json();
  const stoppedResponse = await control("stop", 3, stopApproval.approvalId, "stop");
  assert.equal(stoppedResponse.status, 200, await stoppedResponse.clone().text());
  const stopped = await stoppedResponse.json();
  assert.equal(stopped.lifecycle.state, "stopped");
  assert.equal((await approval("resume", 4, "terminal-resume")).status, 409);
  assert.equal((await capture([exposure("after-stop", "later", stopped.lifecycle.boundaryMs)])).reason, "enrollment_held");
  assert.equal((await capture([outcome("after-stop-outcome", stopped.lifecycle.boundaryMs)])).inserted, 1);
  assert.deepEqual(await (await req(`/v1/runs/${run.runId}/reports/latest`, "GET", undefined, "latest", executor)).json(), snapshot);
  const audit = await (await req(`/v1/runs/${run.runId}/publication-audit`, "GET", undefined, "audit", token)).json();
  assert.deepEqual(audit.controls.map(row => row.action), ["pause", "resume", "stop"]);
  assert(audit.controls.every(row => row.policy_revision === run.revision));
  const second = await req("/v1/runs", "POST", { flagKey: "lifecycle-rollback", startsAtMs: now - 1000, endsAtMs: now + 600000, conversionEvent: "purchase" }, "rollback-draft", executor);
  assert.equal(second.status, 201);
  const rollbackRun = await second.json();
  const secondPublishApproval = await (await approve(rollbackRun)).json();
  assert.equal((await execute(rollbackRun, secondPublishApproval.approvalId, "rollback-publish")).status, 200);
  const rollbackApprovalResponse = await req(`/v1/runs/${rollbackRun.runId}/lifecycle-approvals`, "POST", { action: "rollback", expectedLifecycleRevision: 1 }, "approve-rollback", approver);
  assert.equal(rollbackApprovalResponse.status, 201);
  const rollbackApproval = await rollbackApprovalResponse.json();
  const rollbackResponse = await req(`/v1/runs/${rollbackRun.runId}/lifecycle`, "POST", { action: "rollback", expectedLifecycleRevision: 1, approvalId: rollbackApproval.approvalId }, "rollback", executor);
  assert.equal(rollbackResponse.status, 200, await rollbackResponse.clone().text());
  assert.equal((await rollbackResponse.json()).lifecycle.state, "rolled_back");
  assert.equal((await req(`/v1/runs/${rollbackRun.runId}/lifecycle-approvals`, "POST", { action: "resume", expectedLifecycleRevision: 2 }, "resume-rollback", approver)).status, 409);
  const deadline = Date.now() + 7000;
  const expiringResponse = await req("/v1/runs", "POST", { flagKey: "lifecycle-deadline", startsAtMs: now - 1000, endsAtMs: deadline, conversionEvent: "purchase" }, "deadline-draft", executor);
  assert.equal(expiringResponse.status, 201);
  const expiring = await expiringResponse.json();
  const deadlinePublicationApproval = await (await approve(expiring)).json();
  assert.equal((await execute(expiring, deadlinePublicationApproval.approvalId, "deadline-publish")).status, 200);
  const deadlineApprove = (action, revision, key) => req(`/v1/runs/${expiring.runId}/lifecycle-approvals`, "POST", { action, expectedLifecycleRevision: revision }, key, approver);
  const deadlineControl = (action, revision, approvalId, key) => req(`/v1/runs/${expiring.runId}/lifecycle`, "POST", { action, expectedLifecycleRevision: revision, approvalId }, key, executor);
  const deadlinePause = await (await deadlineApprove("pause", 1, "deadline-pause-approval")).json();
  assert.equal((await deadlineControl("pause", 1, deadlinePause.approvalId, "deadline-pause")).status, 200);
  const deadlineResume = await (await deadlineApprove("resume", 2, "deadline-resume-approval")).json();
  failUpdate = true;
  assert.equal((await deadlineControl("resume", 2, deadlineResume.approvalId, "deadline-resume")).status, 503);
  await delay(Math.max(0, deadline - Date.now() + 50));
  assert.equal((await deadlineControl("resume", 2, deadlineResume.approvalId, "deadline-resume")).status, 409);
  const deadlineStop = await (await deadlineApprove("stop", 2, "deadline-stop-approval")).json();
  assert.equal((await deadlineControl("stop", 2, deadlineStop.approvalId, "deadline-stop")).status, 200);
  await stop();
  await start();
  assert.deepEqual(await (await control("stop", 3, stopApproval.approvalId, "stop")).json(), stopped);
  console.log("PASS approved lifecycle, propagation failure, lineage, reports, and restart");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await new Promise((resolve) => proxy.close(resolve));
  await rm(root, { recursive: true, force: true });
}
