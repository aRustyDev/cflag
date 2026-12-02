import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const root = await mkdtemp(join(tmpdir(), "cflag-catalog-"));
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
let keyFetches = 0;
let keyEndpointAvailable = false;
const certs = createServer((request, response) => {
  if (request.url !== "/cdn-cgi/access/certs") return response.writeHead(404).end();
  keyFetches++;
  if (!keyEndpointAvailable) return response.writeHead(503).end();
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
});
await new Promise(resolve => certs.listen(0, "127.0.0.1", resolve));
const issuer = "http://127.0.0.1:" + certs.address().port;
const audience = "fixture-audience";
const sign = async (claims = {}, subject = "fixture-operator", aud = audience) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(aud).setSubject(subject).setExpirationTime("1h").sign(privateKey);
const token = await sign();
const base = "http://127.0.0.1:18788";
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_TEST_FAULTS: "0", CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server;
let output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18788"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
try {
  await start();
  const input = { flagKey: "catalog-fixture", startsAtMs: 1900000000000, endsAtMs: 1900003600000, conversionEvent: "purchase" };
  const unavailable = await req("/v1/runs", "POST", input);
  assert.equal(unavailable.status, 503, await unavailable.clone().text());
  assert.deepEqual(await unavailable.json(), { error: "access_keys_unavailable" });
  assert.equal(keyFetches, 1);
  keyEndpointAvailable = true;
  const initial = await req("/v1/runs", "POST", input);
  assert.equal(initial.status, 201, await initial.clone().text());
  assert.equal(initial.headers.get("cache-control"), "no-store");
  const run = await initial.json();
  assert.equal(run.revision, 1);
  assert.equal(run.coveragePct, 100);
  assert.equal(run.attributionMs, 86400000);
  assert.equal(run.deliveryGraceMs, 3600000);
  assert.equal(run.minMaturePerArm, 100);
  assert.equal(run.outcomesEndAtMs, input.endsAtMs + 86400000);
  assert.equal(run.finalizeAtMs, run.outcomesEndAtMs + 3600000);
  assert.equal(run.publicationState, "draft");
  assert.equal(run.confirmedPolicy, null);
  assert.deepEqual(await (await req(`/v1/runs/${run.runId}`)).json(), run);
  const { privateKey: forgedKey } = await generateKeyPair("RS256");
  const forged = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-operator").setExpirationTime("1h").sign(forgedKey);
  assert.equal((await req(`/v1/runs/${run.runId}`, "GET", undefined, "x", forged)).status, 401);
  const wrongIssuer = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer("https://wrong.example").setAudience(audience).setSubject("fixture-operator").setExpirationTime("1h").sign(privateKey);
  assert.equal((await req(`/v1/runs/${run.runId}`, "GET", undefined, "x", wrongIssuer)).status, 401);
  const foreignToken = await sign({}, "foreign-operator");
  const captureToken = await sign({ type: "app", common_name: "capture-only" }, "");
  for (const denied of [foreignToken, captureToken]) {
    assert.equal((await req(`/v1/runs/${run.runId}`, "GET", undefined, "x", denied)).status, 403);
    assert.equal((await req("/v1/runs", "POST", { ...input, flagKey: "denied-draft" }, "denied", denied)).status, 403);
    assert.equal((await req(`/v1/runs/${run.runId}/publish`, "POST", { expectedRevision: 1 }, "denied-publish", denied)).status, 403);
  }
  const browserHeaders = { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": "csrf", "content-type": "application/json", "Cookie": "CF_Authorization=example" };
  for (const origin of [undefined, "https://foreign.example"]) {
    const headers = { ...browserHeaders, ...(origin ? { Origin: origin } : {}) };
    const response = await fetch(base + "/v1/runs", { method: "POST", headers, body: JSON.stringify({ ...input, flagKey: "csrf-denied" }) });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const sameOrigin = await fetch(base + "/v1/runs", { method: "POST", headers: { ...browserHeaders, Origin: base }, body: JSON.stringify({ ...input, flagKey: "csrf-allowed" }) });
  assert.equal(sameOrigin.status, 201);
  const auditResponse = await fetch(`${base}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-api-ExperimentCatalog/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "catalog/cflag/local", queries: [{ sql: "SELECT actor, action FROM admin_audit ORDER BY id" }] }) });
  const audit = (await auditResponse.json()).result[0].rows;
  assert.deepEqual(audit, [["fixture-operator", "create-draft"], ["fixture-operator", "create-draft"]]);
  assert.equal(keyFetches, 2);
  keyEndpointAvailable = false;
  assert.deepEqual(await (await req("/v1/runs/" + run.runId)).json(), run);
  assert.equal(keyFetches, 2, "warm isolate reused the remote signing-key cache");
  assert.equal((await req("/v1/runs/" + run.runId, "GET", undefined, "x", "bad.token.here")).status, 401);
  assert.equal((await fetch(base + "/__poc/capture", { method: "POST" })).status, 404);

  const maxKey = "X0-_" + "a".repeat(60);
  const acceptedKey = await req("/v1/runs", "POST", { ...input, flagKey: maxKey }, "flag-key-limit");
  assert.equal(acceptedKey.status, 201);
  assert.equal((await acceptedKey.json()).flagKey, maxKey);
  for (const flagKey of [maxKey + "a", "bad.key", "bad\n", ""]) {
    assert.equal((await req("/v1/runs", "POST", { ...input, flagKey }, "rejected-key")).status, 400, JSON.stringify(flagKey));
  }
  const serviceClaims = { type: "app", common_name: "fixture-operator" };
  const serviceToken = await sign(serviceClaims, "");
  const serviceInput = { ...input, flagKey: "service-draft" };
  const serviceCookie = await fetch(base + "/v1/runs", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": serviceToken, "Idempotency-Key": "service-cookie", "content-type": "application/json", "Cookie": "CF_Authorization=example" }, body: JSON.stringify({ ...input, flagKey: "service-cookie-draft" }) });
  assert.equal(serviceCookie.status, 201);
  const service = await req("/v1/runs", "POST", serviceInput, "draft-key", serviceToken);
  assert.equal(service.status, 201, await service.clone().text());
  const serviceRun = await service.json();
  assert.deepEqual(await (await req("/v1/runs", "POST", serviceInput, "draft-key", serviceToken)).json(), serviceRun);
  assert.deepEqual(await (await req("/v1/runs", "POST", input)).json(), run);
  assert.equal((await req("/v1/runs/" + run.runId, "GET", undefined, "x", await sign({}, ""))).status, 401);
  assert.equal((await req("/v1/runs/" + run.runId, "GET", undefined, "x", await sign(serviceClaims, "", "wrong-app"))).status, 401);
  for (const [project, environment] of [["one/two", "three"], ["one", "two/three"]]) {
    const invalid = spawnSync(process.execPath, ["--input-type=module", "-e", 'await import("./cloudflare.config.ts")'], {
      env: { ...env, CFLAG_PROJECT: project, CFLAG_ENVIRONMENT: environment }, encoding: "utf8",
    });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /cannot contain '\/'/);
  }

  await stop();
  env.CFLAG_TEST_FAULTS = "1";
  await start();
  const lost = await fetch(base + "/v1/runs", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": "lost-key", "content-type": "application/json", "X-Cflag-Test-Fault": "lost-reply" }, body: JSON.stringify({ ...input, flagKey: "lost-reply-fixture" }) });
  assert.equal(lost.status, 503);
  await stop();
  await start();
  const recovered = await req("/v1/runs", "POST", { ...input, flagKey: "lost-reply-fixture" }, "lost-key");
  assert.equal(recovered.status, 201);
  const recoveredRun = await recovered.json();
  const recoveredAgain = await req("/v1/runs", "POST", { ...input, flagKey: "lost-reply-fixture" }, "lost-key");
  assert.deepEqual(await recoveredAgain.json(), recoveredRun);
  assert.equal((await req("/v1/runs", "POST", { ...input, flagKey: "lost-reply-fixture", conversionEvent: "different" }, "lost-key")).status, 409);
  const countResponse = await fetch(`${base}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-api-ExperimentCatalog/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "catalog/cflag/local", queries: [{ sql: "SELECT id FROM runs WHERE flag_key = 'lost-reply-fixture'" }] }) });
  assert.equal(countResponse.status, 200, await countResponse.clone().text());
  assert.equal((await countResponse.json()).result[0].rows.length, 1);
  const replay = await req("/v1/runs", "POST", { conversionEvent: "purchase", endsAtMs: input.endsAtMs, startsAtMs: input.startsAtMs, flagKey: input.flagKey, coveragePct: 100, attributionMs: 86400000, deliveryGraceMs: 3600000, minMaturePerArm: 100 });
  assert.equal(replay.status, 201);
  assert.deepEqual(await replay.json(), run);
  assert.equal((await req("/v1/runs", "POST", { ...input, conversionEvent: "changed" })).status, 409);
  assert.equal((await req("/v1/runs", "POST", input, "another-key")).status, 409);
  assert.equal((await req("/v1/runs", "POST", { ...input, flagKey: "invalid", endsAtMs: input.startsAtMs }, "invalid")).status, 400);
  assert.equal((await req("/v1/runs", "POST", { ...input, flagKey: "scope-override", project: "foreign" }, "scope-override")).status, 400);
  assert.equal((await req("/v1/runs", "POST", { ...input, flagKey: "id-override", runId: "chosen" }, "id-override")).status, 400);
  const concurrentInput = { ...input, flagKey: "concurrent-fixture" };
  const concurrent = await Promise.all(Array.from({ length: 6 }, () => req("/v1/runs", "POST", concurrentInput, "concurrent-key")));
  assert(concurrent.every((response) => response.status === 201));
  const concurrentRuns = await Promise.all(concurrent.map((response) => response.json()));
  assert(concurrentRuns.every((candidate) => candidate.runId === concurrentRuns[0].runId));
  assert.equal((await req("/v1/runs/missing")).status, 404);
  assert.equal((await req(`/v1/runs/${run.runId}`, "GET", undefined, "x", "bad.token.here")).status, 401);
  const expired = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-operator").setExpirationTime("1s ago").sign(privateKey);
  assert.equal((await req(`/v1/runs/${run.runId}`, "GET", undefined, "x", expired)).status, 401);
  await stop();
  env.CFLAG_ENVIRONMENT = "foreign";
  env.CFLAG_AUTHORITY_BOOTSTRAP = "fixture-operator";
  await start();
  assert.equal((await req("/v1/authority/grants", "PUT", { actor: "fixture-operator", roles: ["admin", "operator"] }, "foreign-grant")).status, 200);
  assert.equal((await req(`/v1/runs/${run.runId}`)).status, 404);
  const foreign = await req("/v1/runs", "POST", input);
  assert.equal(foreign.status, 201);
  const foreignRun = await foreign.json();
  assert.notEqual(foreignRun.runId, run.runId);
  assert.equal(foreignRun.environment, "foreign");
  await stop();
  env.CFLAG_ENVIRONMENT = "local";
  await start();
  assert.equal((await req(`/v1/runs/${foreignRun.runId}`)).status, 404);
  assert.deepEqual(await (await req(`/v1/runs/${run.runId}`)).json(), run);
  console.log("PASS normal admin ingress, remote signing keys and failure handling, service actors, flag validation, and durable scope isolation");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await new Promise(resolve => certs.close(resolve));
  await rm(root, { recursive: true, force: true });
}
