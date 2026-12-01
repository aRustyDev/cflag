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
const base = "http://127.0.0.1:18788";
const env = { ...process.env, CFLAG_TEST_FAULTS: "1", CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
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
  await start();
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
  console.log("PASS persisted draft, default schedule, signed authentication, replay, conflict, restart and scope isolation");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
