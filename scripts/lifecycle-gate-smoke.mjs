import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const root = await mkdtemp(join(tmpdir(), "cflag-lifecycle-gate-"));
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com";
const audience = "fixture-audience";
const sign = async (claims = {}) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-operator").setExpirationTime("1h").sign(privateKey);
const token = await sign();
const base = "http://127.0.0.1:18803";
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_PRODUCERS: JSON.stringify(["cflag-fixture", "fixture-second"]), CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server;
let output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18803"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
async function post(path, body) {
  const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return response.json();
}
try {
  await start();
  const now = Date.now();
  async function createRun(flagKey) {
    const response = await req("/v1/runs", "POST", { flagKey, startsAtMs: now - 1000, endsAtMs: now + 600000, conversionEvent: "purchase" }, `draft-${flagKey}`);
    assert.equal(response.status, 201);
    const run = await response.json();
    assert.equal((await post("/__poc/setup-ledger", { runId: run.runId })).ok, true);
    return run;
  }
  const run = await createRun("lifecycle-gate");
  const gate = (action, revision, operationId) => post("/__poc/lifecycle-gate", { runId: run.runId, action, revision, operationId });
  const capture = (events) => post("/__poc/capture", { runId: run.runId, events });
  const exposure = (eventId, subjectKey, occurredAtMs, arm = "control") => ({ schemaVersion: 1, eventId, occurredAtMs, kind: "exposure", subjectKey, policyRevision: 1, arm });
  const outcome = (eventId, occurredAtMs) => ({ schemaVersion: 1, eventId, occurredAtMs, kind: "outcome", subjectKey: "existing", policyRevision: 1, conversionEvent: "purchase" });
  const existing = exposure("existing", "existing", now - 100);
  const original = await capture([existing]);
  assert.equal(original.inserted, 1);
  assert.equal((await capture([exposure("crossover", "existing", now - 50, "treatment")])).inserted, 1);
  const paused = await gate("pause", 2, "pause-1");
  assert.equal(paused.state, "paused");
  assert.deepEqual(await gate("pause", 2, "pause-1"), paused);
  assert.equal(await gate("pause", 2, "conflicting"), null);
  assert.equal(await gate("resume", 2, "stale-resume"), null);
  const denied = exposure("new-during-pause", "new", paused.boundaryMs);
  assert.equal((await capture([denied])).reason, "enrollment_held");
  assert.equal((await capture([existing])).duplicates, 1);
  assert.deepEqual((await capture([existing])).receipts, original.receipts);
  assert.equal((await capture([exposure("pending", "pending", paused.boundaryMs - 1)])).inserted, 1);
  assert.equal((await capture([exposure("existing-again", "existing", paused.boundaryMs)])).inserted, 1);
  assert.equal((await capture([exposure("crossover-during-pause", "existing", paused.boundaryMs, "treatment")])).reason, "enrollment_held");
  assert.equal((await capture([outcome("conversion", paused.boundaryMs)])).inserted, 1);
  await delay(10);
  const resumed = await gate("resume", 3, "resume-1");
  assert.equal(resumed.state, "active");
  assert.equal((await capture([denied])).reason, "enrollment_held");
  assert.equal((await capture([exposure("new-after-resume", "new", resumed.boundaryMs)])).inserted, 1);
  await delay(10);
  const stopped = await gate("stop", 4, "stop-1");
  assert.equal(stopped.state, "stopped");
  assert.equal((await capture([exposure("new-after-stop", "later", stopped.boundaryMs)])).reason, "enrollment_held");
  assert.equal((await capture([outcome("conversion-after-stop", stopped.boundaryMs)])).inserted, 1);
  assert.equal(await gate("resume", 5, "resume-after-stop"), null);
  await stop();
  await start();
  assert.deepEqual(await gate("stop", 4, "stop-1"), stopped);
  assert.deepEqual((await capture([existing])).receipts, original.receipts);
  const other = await createRun("lifecycle-rollback");
  const rolledBack = await post("/__poc/lifecycle-gate", { runId: other.runId, action: "rollback", revision: 2, operationId: "rollback-1" });
  assert.equal(rolledBack.state, "rolled_back");
  assert.equal(await post("/__poc/lifecycle-gate", { runId: other.runId, action: "resume", revision: 3, operationId: "rollback-resume" }), null);
  console.log("PASS lifecycle fact gate boundaries, eligible work, retry, resume, stop, rollback, and restart");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
