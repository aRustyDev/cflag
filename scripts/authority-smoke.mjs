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
const base = "http://127.0.0.1:18794";
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_AUTHORITY_ENABLED: "1", CFLAG_AUTHORITY_BOOTSTRAP: "fixture-operator", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", FLAGSHIP_APP_ID: "0000000000000000000000000000cf10", FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18795", CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server;
let output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18794"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
const proxy = createServer(async (incoming, outgoing) => {
  try {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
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
    const response = await fetch(base + incoming.url, { method: incoming.method, headers: { "content-type": "application/json" }, body: incoming.method === "POST" ? Buffer.concat(chunks) : undefined });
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
await new Promise((resolve) => proxy.listen(18795, "127.0.0.1", resolve));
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
  const initialGrant = { actor: "fixture-approver", roles: ["approver"] };
  assert.equal((await req("/v1/authority/grants", "PUT", initialGrant, "stable-grant", token)).status, 200);
  assert.equal((await req("/v1/authority/grants", "PUT", initialGrant, "stable-grant", token)).status, 200);
  assert.equal((await req("/v1/authority/grants", "PUT", { ...initialGrant, roles: [] }, "stable-grant", token)).status, 409);
  assert.equal((await grant("fixture-executor", ["operator"])).status, 200);
  assert.equal((await grant("service:fixture", ["approver"])).status, 400);
  const startsAtMs = Date.now() + 600000;
  const create = await req("/v1/runs", "POST", { flagKey: "authority-smoke", startsAtMs, endsAtMs: startsAtMs + 600000, conversionEvent: "purchase" }, "draft", executor);
  assert.equal(create.status, 201, await create.clone().text());
  const run = await create.json();
  assert.equal((await approve(run, executor)).status, 403);
  assert.equal((await req(`/v1/runs/${run.runId}/approvals`, "POST", { expectedRevision: run.revision + 1 }, "stale-revision", approver)).status, 409);
  const stableApproval = await (await req(`/v1/runs/${run.runId}/approvals`, "POST", { expectedRevision: run.revision }, "stable-approval", approver)).json();
  assert.deepEqual(await (await req(`/v1/runs/${run.runId}/approvals`, "POST", { expectedRevision: run.revision }, "stable-approval", approver)).json(), stableApproval);
  assert.equal((await execute(run, "missing")).status, 403);
  const otherResponse = await req("/v1/runs", "POST", { flagKey: "authority-adjacent", startsAtMs, endsAtMs: startsAtMs + 600000, conversionEvent: "purchase" }, "adjacent-draft", executor);
  assert.equal(otherResponse.status, 201);
  const otherRun = await otherResponse.json();
  const stale = await (await approve(run)).json();
  assert.equal((await grant("fixture-approver", [])).status, 200);
  assert.equal((await execute(run, stale.approvalId)).status, 403);
  assert.equal((await execute(run, stableApproval.approvalId)).status, 403);
  assert.equal((await grant("fixture-approver", ["approver"])).status, 200);
  assert.equal((await execute(run, stale.approvalId)).status, 403);
  const approved = await (await approve(run)).json();
  assert.equal((await execute(otherRun, approved.approvalId)).status, 403);
  assert.equal((await req(`/v1/runs/${run.runId}/publish`, "POST", { expectedRevision: run.revision + 1, approvalId: approved.approvalId }, "stale-publish", executor)).status, 409);
  assert.equal((await grant("fixture-executor", [])).status, 200);
  assert.equal((await execute(run, approved.approvalId)).status, 403);
  assert.equal((await grant("fixture-executor", ["operator"])).status, 200);
  await stop();
  await start();
  loseCreate = true;
  assert.equal((await execute(run, approved.approvalId)).status, 503);
  assert.equal((await execute(run, approved.approvalId)).status, 200);
  const replays = await Promise.all(Array.from({ length: 4 }, () => execute(run, approved.approvalId)));
  assert(replays.every(response => response.status === 200));
  assert.equal((await execute(run, approved.approvalId, "different-key")).status, 403);
  assert.equal((await req(`/v1/runs/${run.runId}/publication-audit`, "GET", undefined, "audit", executor)).status, 403);
  const auditResponse = await req(`/v1/runs/${run.runId}/publication-audit`, "GET", undefined, "audit", token);
  assert.equal(auditResponse.status, 200);
  const auditDocument = await auditResponse.json();
  assert.equal(auditDocument.actions.filter(action => action.action === "execute-publish").length, 1);
  assert.equal(auditDocument.approvals.find(approval => approval.id === approved.approvalId).executor, "fixture-executor");
  const audit = await query("cflag-api-ExperimentCatalog", "catalog/cflag/local", `SELECT actor, action, subject FROM authority_audit WHERE action = 'execute-publish' AND subject = '${run.runId}'`);
  assert.deepEqual(audit, [["fixture-executor", "execute-publish", run.runId]]);
  assert.equal(proxyCreates, 1);

  const closeApproval = async (candidate, key, assertion = approver, revision = 1) =>
    req(`/v1/runs/${candidate.runId}/close-approvals`, "POST", { expectedLifecycleRevision: revision }, key, assertion);
  const close = async (candidate, approvalId, key, assertion = executor, revision = 1) =>
    req(`/v1/runs/${candidate.runId}/close-enrollment`, "POST", { expectedLifecycleRevision: revision, approvalId }, key, assertion);
  assert.equal((await closeApproval(run, "too-early")).status, 409);
  assert.equal((await closeApproval(otherRun, "draft-close")).status, 409);
  const pastStart = Date.now() - 120000;
  const pastResponse = await req("/v1/runs", "POST", { flagKey: "authority-close", startsAtMs: pastStart, endsAtMs: pastStart + 60000, conversionEvent: "purchase" }, "past-draft", executor);
  assert.equal(pastResponse.status, 201);
  const pastRun = await pastResponse.json();
  const publishApproval = await (await approve(pastRun)).json();
  assert.equal((await execute(pastRun, publishApproval.approvalId, "past-publish")).status, 200);
  const exposure = { schemaVersion: 1, eventId: "prior-exposure", occurredAtMs: pastStart + 1000, kind: "exposure", subjectKey: "synthetic", policyRevision: 1, arm: "control" };
  const capture = async () => fetch(`${base}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: pastRun.runId, events: [exposure] }) });
  assert.equal((await (await capture()).json()).inserted, 1);
  const report = await req(`/v1/runs/${pastRun.runId}/report-jobs`, "POST", {}, "before-close-report", executor);
  assert.equal(report.status, 202);
  const reportStatusUrl = (await report.json()).statusUrl;
  let reportState;
  for (let attempt = 0; attempt < 60; attempt++) {
    reportState = await (await req(reportStatusUrl, "GET", undefined, "status", executor)).json();
    if (reportState.state === "complete" || reportState.state === "failed") break;
    await delay(250);
  }
  assert.equal(reportState.state, "complete");
  const latestBefore = await (await req(`/v1/runs/${pastRun.runId}/reports/latest`, "GET", undefined, "latest", executor)).json();
  assert.equal((await closeApproval(pastRun, "service-close-approval", executor)).status, 403);
  assert.equal((await closeApproval(pastRun, "wrong-close-revision", approver, 2)).status, 409);
  const staleClose = await (await closeApproval(pastRun, "stale-close-approval")).json();
  assert.equal((await grant("fixture-approver", [])).status, 200);
  assert.equal((await close(pastRun, staleClose.approvalId, "revoked-close")).status, 403);
  assert.equal((await grant("fixture-approver", ["approver"])).status, 200);
  assert.equal((await close(pastRun, staleClose.approvalId, "revoked-close")).status, 403);
  const firstClose = await (await closeApproval(pastRun, "first-close-approval")).json();
  const secondClose = await (await closeApproval(pastRun, "second-close-approval")).json();
  assert.equal((await close(otherRun, firstClose.approvalId, "wrong-run")).status, 403);
  assert.equal((await grant("fixture-executor", [])).status, 200);
  assert.equal((await close(pastRun, firstClose.approvalId, "first-close")).status, 403);
  assert.equal((await grant("fixture-executor", ["operator"])).status, 200);
  const competing = await Promise.all([
    close(pastRun, firstClose.approvalId, "first-close"),
    close(pastRun, secondClose.approvalId, "second-close"),
  ]);
  assert.deepEqual(competing.map(response => response.status).sort(), [200, 409]);
  const winnerIndex = competing.findIndex(response => response.status === 200);
  const winner = await competing[winnerIndex].json();
  const winningApproval = [firstClose, secondClose][winnerIndex];
  const winningKey = ["first-close", "second-close"][winnerIndex];
  assert.equal(winner.lifecycle.state, "closed");
  assert.equal(winner.lifecycle.revision, 2);
  assert.equal(winner.revision, pastRun.revision);
  assert.deepEqual(await (await close(pastRun, winningApproval.approvalId, winningKey)).json(), winner);
  assert.equal((await close(pastRun, winningApproval.approvalId, winningKey, executor, 2)).status, 403);
  assert.equal((await (await capture()).json()).duplicates, 1);
  assert.deepEqual(await (await req(`/v1/runs/${pastRun.runId}/reports/latest`, "GET", undefined, "latest", executor)).json(), latestBefore);
  const closeAuditResponse = await req(`/v1/runs/${pastRun.runId}/publication-audit`, "GET", undefined, "audit-close", token);
  const closeAudit = await closeAuditResponse.json();
  const executions = closeAudit.actions.filter(action => action.action === "execute-close");
  assert.equal(executions.length, 1);
  assert.equal(executions[0].actor, "fixture-executor");
  assert.equal(executions[0].detail, winningApproval.approvalId);
  assert.equal(closeAudit.lifecycleApprovals.find(approval => approval.id === winningApproval.approvalId).approver, "fixture-approver");
  await stop();
  await start();
  assert.deepEqual(await (await close(pastRun, winningApproval.approvalId, winningKey)).json(), winner);
  console.log("PASS scoped grants, publication, approved closure, revocation, concurrency, restart, and audit");
} finally {
  await stop();
  await new Promise((resolve) => proxy.close(resolve));
  await rm(root, { recursive: true, force: true });
}
