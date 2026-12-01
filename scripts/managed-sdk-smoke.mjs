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
const env = { ...process.env, CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", FLAGSHIP_APP_ID: "0000000000000000000000000000cf10", FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18795", CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_SUBJECT_SECRET: "synthetic-secret", CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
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

async function action(path, body, fault) {
  return fetch(`${base}/__managed/${path}`, { method: "POST", headers: { "content-type": "application/json", ...(fault ? { "X-Cflag-Test-Fault": fault } : {}) }, body: JSON.stringify(body) });
}
async function json(response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return status === 200 ? response.json() : null;
}
try {
  await start();
  const run = await draft("managed-sdk", Date.now() - 5000);
  assert.equal((await publish(run)).status, 200);
  await stop();
  env.CFLAG_MANAGED_RUN = JSON.stringify({ flagKey: run.flagKey, runId: run.runId, policyRevision: run.revision, startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs, coveragePct: run.coveragePct, conversionEvent: run.conversionEvent, project: run.project, environment: run.environment });
  await start();
  const identities = {};
  for (let i = 0; i < 200 && Object.keys(identities).length < 2; i++) {
    const userId = `sdk-user-${i}`;
    const result = await json(await action("evaluate", { userId }));
    if (result.enrollment) identities[result.experience] ??= userId;
  }
  assert(identities.control && identities.treatment);
  const facts = () => query("cflag-api-ExperimentFacts", `facts/cflag/local/${run.runId}`, "SELECT event_id, kind, occurred_at_ms, subject_key, conversion_event FROM facts ORDER BY seq");
  const operations = () => query("cflag-fixture-FixtureOperations", "cflag/local", "SELECT id, effect, record FROM operations ORDER BY id");
  for (const arm of ["control", "treatment"]) {
    const input = { operationId: `pre-${arm}`, userId: identities[arm] };
    await json(await action("experience", input, "before_commit"), 503);
    assert(!(await facts()).some(row => row[0] === JSON.stringify([input.operationId, run.runId, "exposure"])));
    assert.equal((await operations()).find(row => row[0] === input.operationId)[1], 0);
    const replay = await json(await action("experience", input));
    assert.equal(replay.record.decision.experience, arm);
    const lost = { operationId: `lost-${arm}`, userId: identities[arm] };
    await json(await action("experience", lost, "lost_reply"), 503);
    const pendingOperation = (await operations()).find(row => row[0] === lost.operationId);
    assert.equal(pendingOperation[1], 0);
    const originalRecord = JSON.parse(pendingOperation[2]);
    const rows = await facts();
    const event = JSON.stringify([lost.operationId, run.runId, "exposure"]);
    assert.equal(rows.filter(row => row[0] === event).length, 1);
    const retried = await json(await action("experience", lost));
    assert.equal(retried.receipt.duplicates, 1);
    assert.deepEqual(retried.record, originalRecord);
    assert.equal(retried.record.occurredAtMs, rows.find(row => row[0] === event)[2]);
    assert.equal((await operations()).find(row => row[0] === lost.operationId)[1], 1);
  }
  const conversion = { operationId: "purchase", experienceOperationId: "lost-treatment" };
  await json(await action("conversion", conversion, "lost_reply"), 503);
  assert.equal((await operations()).find(row => row[0] === "purchase")[1], 1);
  const before = await facts();
  const outcomeId = JSON.stringify(["purchase", run.runId, "outcome"]);
  assert.equal(before.filter(row => row[0] === outcomeId).length, 1);
  await stop();
  await start();
  const retried = await json(await action("conversion", conversion));
  assert.equal(retried.receipt.duplicates, 1);
  assert.equal(retried.record.occurredAtMs, before.find(row => row[0] === outcomeId)[2]);
  assert.equal(before.find(row => row[0] === outcomeId)[4], "purchase");
  assert.equal(before.find(row => row[0] === outcomeId)[3], before.find(row => row[0] === JSON.stringify(["lost-treatment", run.runId, "exposure"]))[3]);
  assert.equal((await action("experience", { operationId: "lost-treatment", userId: "other" })).status, 409);
  assert.deepEqual(await facts(), before);
  const baseline = await json(await action("experience", { operationId: "missing" }));
  assert.equal(baseline.record.decision.reason, "missing_identity");
  await stop();
  const mismatch = JSON.parse(env.CFLAG_MANAGED_RUN);
  mismatch.policyRevision++;
  env.CFLAG_MANAGED_RUN = JSON.stringify(mismatch);
  await start();
  const stale = await json(await action("experience", { operationId: "stale", userId: identities.control }));
  assert.equal(stale.record.decision.reason, "policy_mismatch");
  assert.equal(stale.receipt, null);
  const partialResponse = await req("/v1/runs", "POST", { flagKey: "sdk-partial", startsAtMs: Date.now() - 5000, endsAtMs: Date.now() + 600000, coveragePct: 40, conversionEvent: "purchase" }, "partial");
  assert.equal(partialResponse.status, 201);
  const partial = await partialResponse.json();
  assert.equal((await publish(partial)).status, 200);
  await stop();
  env.CFLAG_MANAGED_RUN = JSON.stringify({ flagKey: partial.flagKey, runId: partial.runId, policyRevision: partial.revision, startsAtMs: partial.startsAtMs, endsAtMs: partial.endsAtMs, coveragePct: partial.coveragePct, conversionEvent: partial.conversionEvent, project: partial.project, environment: partial.environment });
  await start();
  let excluded;
  for (let i = 0; i < 200 && !excluded; i++) {
    const userId = `partial-${i}`;
    const decision = await json(await action("evaluate", { userId }));
    if (!decision.enrollment) excluded = userId;
  }
  assert(excluded);
  const ineligible = await json(await action("experience", { operationId: "excluded", userId: excluded }));
  assert.equal(ineligible.record.decision.reason, "ineligible");
  assert.equal(ineligible.receipt, null);
  console.log("PASS managed SDK exposure, failures, retries, conversion and baseline");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await new Promise(resolve => proxy.close(resolve));
  await rm(root, { recursive: true, force: true });
}
