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
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", FLAGSHIP_APP_ID: "0000000000000000000000000000cf10", FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18795", CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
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
try {
  await start();
  const run = await draft("publish-lost");
  expectedRun = run;
  loseCreate = true;
  assert.equal((await publish(run)).status, 503);
  assert.equal(proxyCreates, 1);
  const pending = await (await req(`/v1/runs/${run.runId}`)).json();
  assert.equal(pending.publicationState, "publishing");
  assert(pending.desiredPolicy);
  const ledger = await query("cflag-api-ExperimentFacts", `facts/cflag/local/${run.runId}`, "SELECT contract FROM run_contract");
  assert.equal(ledger.length, 1);
  await stop();
  await start();
  const confirmedResponse = await publish(run);
  assert.equal(confirmedResponse.status, 200, await confirmedResponse.clone().text());
  const confirmed = await confirmedResponse.json();
  assert.equal(proxyCreates, 1);
  assert.equal(confirmed.publicationState, "confirmed");
  assert.equal(confirmed.confirmedPolicy.digest, confirmed.desiredPolicy.digest);
  assert.equal(confirmed.launchWarning, false);
  const captured = await fetch(`${base}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId, events: [{ schemaVersion: 1, eventId: "confirmed-event", occurredAtMs: run.startsAtMs, kind: "exposure", subjectKey: "synthetic", policyRevision: run.revision, arm: "control" }] }) });
  assert.equal(captured.status, 200, await captured.clone().text());
  assert.equal((await captured.json()).inserted, 1);
  assert.deepEqual(await (await publish(run)).json(), confirmed);
  assert.equal((await publish(run, `publish-${run.flagKey}`, 2)).status, 409);
  assert.equal((await publish({ ...run, runId: "missing" })).status, 404);
  const matching = await draft("publish-matching");
  const variations = Object.fromEntries(["control", "treatment", "excluded"].map((arm) => [arm, { schemaVersion: 1, runId: matching.runId, policyRevision: 1, arm, startsAtMs: matching.startsAtMs, endsAtMs: matching.endsAtMs }]));
  const matchingFlag = { key: matching.flagKey, enabled: true, default_variation: "excluded", variations, rules: [
    { priority: 1, conditions: [], serve_variation: "control", rollout: { percentage: 50, attribute: "targetingKey" } },
    { priority: 2, conditions: [], serve_variation: "treatment", rollout: { percentage: 100, attribute: "targetingKey" } },
  ] };
  const preexisting = await fetch(`${explorer}/flagship/apps/${appId}/flags`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(matchingFlag) });
  assert.equal(preexisting.status, 201, await preexisting.clone().text());
  const previousCreates = proxyCreates;
  assert.equal((await publish(matching)).status, 200);
  assert.equal(proxyCreates, previousCreates);
  assert.equal((await publish(matching, `publish-${run.flagKey}`)).status, 409);
  const audit = await query("cflag-api-ExperimentCatalog", "catalog/cflag/local", `SELECT state FROM publish_audit WHERE run_id = '${run.runId}' ORDER BY id`);
  assert(audit.length >= 3);
  const conflict = await draft("publish-conflict");
  const flag = { key: conflict.flagKey, enabled: true, default_variation: "excluded", variations: { excluded: { different: true } }, rules: [] };
  const pre = await fetch(`${explorer}/flagship/apps/${appId}/flags`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(flag) });
  assert.equal(pre.status, 201, await pre.clone().text());
  assert.equal((await publish(conflict)).status, 409);
  assert.equal((await (await req(`/v1/runs/${conflict.runId}`)).json()).publicationState, "conflict");
  const after = await (await fetch(`${explorer}/flagship/apps/${appId}/flags/${conflict.flagKey}`)).json();
  assert.deepEqual(after.result.variations, flag.variations);
  const late = await draft("publish-late", Date.now() + 1000);
  const lateResponse = await publish(late);
  assert.equal(lateResponse.status, 200, await lateResponse.clone().text());
  const lateResult = await lateResponse.json();
  assert.equal(lateResult.launchWarning, true);
  assert.equal(lateResult.startsAtMs, late.startsAtMs);
  const boundary = await draft("publish-boundary");
  const boundaryResponse = await fetch(`${base}/v1/runs/${boundary.runId}/publish`, { method: "POST", headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": "boundary", "X-Cflag-Test-Confirmed-At": String(boundary.startsAtMs - 60000) }, body: JSON.stringify({ expectedRevision: 1 }) });
  assert.equal(boundaryResponse.status, 200, await boundaryResponse.clone().text());
  assert.equal((await boundaryResponse.json()).launchWarning, false);
  const inside = await draft("publish-inside");
  const insideResponse = await fetch(`${base}/v1/runs/${inside.runId}/publish`, { method: "POST", headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": "inside", "X-Cflag-Test-Confirmed-At": String(inside.startsAtMs - 59999) }, body: JSON.stringify({ expectedRevision: 1 }) });
  assert.equal(insideResponse.status, 200, await insideResponse.clone().text());
  assert.equal((await insideResponse.json()).launchWarning, true);
  const race = await draft("publish-race");
  holdCreate = true;
  createObserved = new Promise((resolve) => onCreateObserved = resolve);
  const stalePromise = publish(race, "race-first");
  await createObserved;
  await query("cflag-api-ExperimentCatalog", "catalog/cflag/local", `UPDATE publish_intents SET lease_until = 0 WHERE run_id = '${race.runId}'`);
  const winner = await publish(race, "race-second");
  assert.equal(winner.status, 200, await winner.clone().text());
  heldResolve();
  assert.equal((await stalePromise).status, 503);
  assert.equal((await (await req(`/v1/runs/${race.runId}`)).json()).publicationState, "confirmed");
  await stop();
  env.CFLAG_ENVIRONMENT = "foreign";
  env.CFLAG_AUTHORITY_BOOTSTRAP = "fixture-operator";
  await start();
  assert.equal((await publish(run)).status, 404);
  console.log("PASS publication intent, ledger, reconciliation, conflict, lease fencing and launch warning");
} catch (error) {
  if (heldResolve) heldResolve();
  console.error(output);
  throw error;
} finally {
  await stop();
  await new Promise((resolve) => proxy.close(resolve));
  await rm(root, { recursive: true, force: true });
}
