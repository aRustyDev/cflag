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
const base = "http://127.0.0.1:18796";
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_PRODUCERS: JSON.stringify(["cflag-fixture", "fixture-second"]), CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server;
let output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18796"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
  const now = Date.now();
  const input = { flagKey: "aggregate-managed", startsAtMs: now - 10000, endsAtMs: now + 10000, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" };
  const create = await req("/v1/runs", "POST", input);
  assert.equal(create.status, 201, await create.clone().text());
  const run = await create.json();
  const setup = await fetch(`${base}/__poc/setup-ledger`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId }) });
  assert.equal(setup.status, 200);
  const aggregate = async (cutoff, watermark) => {
    const response = await fetch(`${base}/__poc/managed-aggregate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId, asOfMs: cutoff, maxSequence: watermark }) });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).aggregate;
  };
  const capture = async (events) => {
    const response = await fetch(`${base}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId, events }) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const empty = await aggregate(now, 0);
  assert.deepEqual(empty, { schemaVersion: 1, control: { assigned: 0, mature: 0, converted: 0 }, treatment: { assigned: 0, mature: 0, converted: 0 }, crossoverSubjects: 0 });
  const exposure = (id, subjectKey, arm, occurredAtMs) => ({ schemaVersion: 1, eventId: id, subjectKey, arm, occurredAtMs, policyRevision: 1, kind: "exposure" });
  const outcome = (id, subjectKey, occurredAtMs) => ({ schemaVersion: 1, eventId: id, subjectKey, occurredAtMs, policyRevision: 1, kind: "outcome", conversionEvent: "purchase" });
  const events = [outcome("co", "c1", now - 1900), exposure("c1", "c1", "control", now - 2000), exposure("c2", "c2", "control", now - 2000), exposure("t1", "t1", "treatment", now - 2000), outcome("to1", "t1", now - 1900), exposure("t2", "t2", "treatment", now - 2000), outcome("to2", "t2", now - 1900), exposure("t3", "t3", "treatment", now - 500)];
  const receipt = await capture(events);
  assert.equal(receipt.inserted, 8);
  const result = await aggregate(now, receipt.receipts.at(-1).sequence);
  assert.deepEqual(await aggregate(now - 3000, 8), empty);
  assert.deepEqual(result, { schemaVersion: 1, control: { assigned: 2, mature: 2, converted: 1 }, treatment: { assigned: 3, mature: 2, converted: 2 }, crossoverSubjects: 0 });
  assert.equal(result.control.converted / result.control.mature, .5);
  assert.equal(result.treatment.converted / result.treatment.mature, 1);
  assert.equal((result.treatment.converted / result.treatment.mature - result.control.converted / result.control.mature) * 100, 50);
  const tie = await capture([exposure("tie-a", "tie", "treatment", now - 2000), exposure("tie-b", "tie", "control", now - 2000)]);
  assert.deepEqual(await aggregate(now, 8), result);
  const withTie = await aggregate(now, tie.receipts.at(-1).sequence);
  assert.equal(withTie.treatment.assigned, 4);
  assert.equal(withTie.crossoverSubjects, 1);
  assert.deepEqual(await aggregate(now, 0), empty);
  console.log("PASS scoped metric, mature binary counts, cutoff, watermark and first-exposure ties");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
