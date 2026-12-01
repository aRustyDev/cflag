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
const base = "http://127.0.0.1:18793";
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_PRODUCERS: JSON.stringify(["cflag-fixture", "fixture-second"]), CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server;
let output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18793"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
  const input = { flagKey: "ledger-test", startsAtMs: now - 1000, endsAtMs: now + 8000, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" };
  const response = await req("/v1/runs", "POST", input);
  assert.equal(response.status, 201, await response.clone().text());
  const run = await response.json();
  const api = `${base}/__poc`;
  const objects = async () => (await (await fetch(`${base}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-api-ExperimentFacts/objects`)).json()).result;
  const capture = async (runId, events, second = false, testReceiptTime) => {
    const response = await fetch(`${api}/${second ? "capture-second" : "capture"}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId, events, testReceiptTime }) });
    return response.json();
  };
  const exp = (id, at = now) => ({ schemaVersion: 1, eventId: id, occurredAtMs: at, kind: "exposure", subjectKey: "subject", policyRevision: 1, arm: "control" });
  const out = (id, at = now) => ({ schemaVersion: 1, eventId: id, occurredAtMs: at, kind: "outcome", subjectKey: "subject", policyRevision: 1, conversionEvent: "purchase" });
  const before = await objects();
  assert.equal((await capture("missing", [exp("missing")])).error, "unknown_run");
  assert.equal((await capture(run.runId, [exp("draft")])).error, "unknown_run");
  assert.deepEqual(await objects(), before);
  const setup = await fetch(`${api}/setup-ledger`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId }) });
  assert.equal(setup.status, 200, await setup.clone().text());
  const unauthorized = await fetch(`${api}/capture-unauthorized`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId, events: [exp("denied")] }) });
  assert.equal((await unauthorized.json()).error, "unknown_run");
  assert.equal((await capture(run.runId, [out("early-outcome")])).inserted, 1);
  assert.equal((await capture(run.runId, [exp("early-exposure")])).inserted, 1);
  const batch = Array.from({length: 50}, (_, i) => exp(`batch-${i}`));
  assert.equal((await capture(run.runId, batch)).inserted, 50);
  assert.equal((await capture(run.runId, [...batch, exp("51")])).error, "invalid");
  const sized = exp("sized");
  sized.subjectKey = "x".repeat(65536 - Buffer.byteLength(JSON.stringify([sized])) + 7);
  assert.equal(Buffer.byteLength(JSON.stringify([sized])), 65536);
  assert.equal((await capture(run.runId, [sized])).inserted, 1);
  assert.equal((await capture(run.runId, [{ ...sized, eventId: "other", subjectKey: sized.subjectKey + "x" }])).error, "invalid");
  const one = await capture(run.runId, [exp("same")]);
  assert.equal(one.inserted, 1);
  const second = await capture(run.runId, [exp("same")], true);
  assert.equal(second.inserted, 1);
  assert.equal(second.receipts[0].producerId, "fixture-second");
  assert.equal((await capture(run.runId, [exp("rolled-back"), { ...exp("same"), arm: "treatment" }])).error, "conflict");
  assert.equal((await capture(run.runId, [exp("rolled-back")])).inserted, 1);
  assert.equal((await capture(run.runId, [exp("invalid-rollback"), { ...out("wrong-metric"), conversionEvent: "wrong" }])).error, "invalid");
  assert.equal((await capture(run.runId, [exp("invalid-rollback")])).inserted, 1);
  assert.equal((await capture(run.runId, [exp("bad-revision", now), { ...exp("revision"), policyRevision: 2 }])).error, "invalid");
  assert.equal((await capture(run.runId, [exp("bad-revision")])).inserted, 1);
  assert.equal((await capture(run.runId, [exp("before", input.startsAtMs - 1)])).error, "invalid");
  assert.equal((await capture(run.runId, [exp("at-start", input.startsAtMs)])).inserted, 1);
  assert.equal((await capture(run.runId, [exp("before-end", input.endsAtMs - 1)])).inserted, 1);
  assert.equal((await capture(run.runId, [exp("at-end", input.endsAtMs)])).error, "invalid");
  assert.equal((await capture(run.runId, [out("out-before", input.startsAtMs - 1)])).error, "invalid");
  assert.equal((await capture(run.runId, [out("out-start", input.startsAtMs)])).inserted, 1);
  assert.equal((await capture(run.runId, [out("out-before-end", input.endsAtMs + input.attributionMs - 1)])).inserted, 1);
  assert.equal((await capture(run.runId, [out("out-end", input.endsAtMs + input.attributionMs)])).error, "invalid");
  assert.equal((await capture(run.runId, [{ ...out("wrong"), conversionEvent: "bad" }])).error, "invalid");
  const finalizeAt = input.endsAtMs + input.attributionMs + input.deliveryGraceMs;
  const graceExposure = { ...exp("grace-exposure"), subjectKey: "grace-subject" };
  const graceOutcome = { ...out("grace-outcome", now + 500), subjectKey: "grace-subject" };
  const accepted = await capture(run.runId, [graceExposure]);
  assert.equal(accepted.inserted, 1);
  assert.equal((await capture(run.runId, [graceOutcome], false, finalizeAt - 1)).inserted, 1);
  assert.equal((await capture(run.runId, [exp("before-close")], false, finalizeAt - 1)).inserted, 1);
  assert.equal((await capture(run.runId, [exp("at-close")], false, finalizeAt)).error, "invalid");
  assert.equal((await capture(run.runId, [exp("same")], false, finalizeAt)).duplicates, 1);
  await delay(Math.max(0, input.endsAtMs + input.attributionMs + input.deliveryGraceMs - Date.now() + 50));
  assert.equal((await capture(run.runId, [exp("late")])).error, "invalid");
  const retry = await capture(run.runId, [exp("same")]);
  assert.equal(retry.duplicates, 1);
  assert.deepEqual(retry.receipts, one.receipts);
  const [submit, boundaryRace] = await Promise.all([
    req(`/v1/runs/${run.runId}/report-jobs`, "POST", {}, "final-report"),
    capture(run.runId, [exp("boundary-race")], false, finalizeAt),
  ]);
  assert.equal(boundaryRace.reason, "delivery_closed");
  assert.equal(submit.status, 202);
  const job = await submit.json();
  let status;
  for (let attempt = 0; attempt < 40; attempt++) {
    status = await (await req(job.statusUrl)).json();
    if (status.state === "complete") break;
    await delay(250);
  }
  assert.equal(status.state, "complete");
  const final = await (await req(`/v1/runs/${run.runId}/reports/latest`)).json();
  assert.equal(final.phase, "final");
  assert.equal(final.control.converted, 2);
  assert.equal((await capture(run.runId, [exp("after-fence")], false, finalizeAt - 1)).reason, "delivery_closed");
  const replay = await capture(run.runId, [graceExposure], false, finalizeAt - 1);
  assert.deepEqual(replay.receipts, accepted.receipts);
  const secondSubmit = await req(`/v1/runs/${run.runId}/report-jobs`, "POST", {}, "final-report-retry");
  const secondJob = await secondSubmit.json();
  let secondStatus;
  for (let attempt = 0; attempt < 40; attempt++) {
    secondStatus = await (await req(secondJob.statusUrl)).json();
    if (secondStatus.state === "complete") break;
    await delay(250);
  }
  assert.equal(secondStatus.state, "complete");
  assert.equal(secondStatus.snapshotId, status.snapshotId);
  assert.equal((await (await req(`/v1/runs/${run.runId}/reports/latest`)).json()).factWatermark, final.factWatermark);
  await stop();
  env.CFLAG_ENVIRONMENT = "foreign";
  await start();
  const foreignBefore = await objects();
  assert.equal((await capture(run.runId, [exp("foreign")])).error, "unknown_run");
  assert.deepEqual(await objects(), foreignBefore);
  console.log("PASS scoped ledger, bounds, atomicity, producers, windows and post-closure retry");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
