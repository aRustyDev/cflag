import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const root = await mkdtemp(join(tmpdir(), "cflag-recovery-admin-"));
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "local-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com", audience = "fixture-audience";
const token = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "local-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-operator").setExpirationTime("1h").sign(privateKey);
const base = "http://127.0.0.1:18815";
const env = { ...process.env, CFLAG_STATE_DIR: join(root, "state"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_RECOVERY_TEST_GATE: "1", CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server, output = "", launch = 0;
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18815"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", data => output += data); server.stderr.on("data", data => output += data);
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await post("/__poc/recovery-admission", { action: "status" })).ok) return; } catch {}
    await delay(500);
  }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise(resolve => server.once("exit", resolve));
  process.kill(-server.pid, "SIGTERM"); await done; server = undefined;
}
async function post(path, body, headers = {}) {
  return fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}
async function gate(action, args = {}) {
  const response = await post("/__poc/recovery-admission", { action, ...args });
  assert.equal(response.status, 200, await response.clone().text()); return response.json();
}
async function query(sql) {
  const response = await post("/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-api-ExperimentCatalog/query", { durable_object_name: "catalog/cflag/local", queries: [{ sql }] });
  assert.equal(response.status, 200, await response.clone().text()); return (await response.json()).result[0].rows;
}
const now = Date.now();
const draft = flagKey => ({ flagKey, startsAtMs: now - 1000, endsAtMs: now + 3600000, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" });
const create = (body, key, fault) => post("/v1/runs", body, { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": key, ...(fault ? { "X-Cflag-Test-Fault": fault } : {}) });
try {
  await start();
  assert.equal((await create(draft("held"), "held")).status, 503);
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), false);
  assert.deepEqual(await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('runs', 'topology_smoke', 'report_migrations')"), []);
  await stop(); await start();
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), false);
  assert.deepEqual(await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('runs', 'topology_smoke', 'report_migrations')"), []);
  assert.equal(await gate("open", { generation: 0 }), true);
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), true);
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), true);
  assert.equal((await query("SELECT name FROM report_migrations")).length, 1);
  const first = await create(draft("first"), "first");
  assert.equal(first.status, 201, await first.clone().text());
  const firstRun = await first.json();
  assert.equal((await gate("status")).active, 0);
  await query("DELETE FROM report_migrations");
  assert.deepEqual(await gate("hold"), { state: "held", generation: 1, active: 0 });
  assert.equal((await create(draft("blocked"), "blocked")).status, 503);
  assert.deepEqual(await query("SELECT flag_key FROM runs ORDER BY flag_key"), [["first"]]);
  await stop(); await start();
  assert.deepEqual(await query("SELECT name FROM report_migrations"), []);
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), false);
  assert.deepEqual(await query("SELECT name FROM report_migrations"), []);
  assert.equal(await gate("open", { generation: 1 }), true);
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), true);
  assert.equal((await query("SELECT name FROM report_migrations")).length, 1);
  const lostBody = draft("committed-uncertain");
  const lost = await create(lostBody, "lost", "recovery-lost-admin-result");
  assert(lost.status >= 500);
  assert.deepEqual(await query("SELECT flag_key FROM runs ORDER BY flag_key"), [["committed-uncertain"], ["first"]]);
  const pending = await gate("outstanding");
  assert.equal(pending.operations.length, 1); assert.equal(pending.operations[0].kind, "control");
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 2, active: 1 });
  assert.equal((await create(draft("draining"), "draining")).status, 503);
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), pending);
  assert.equal((await query("SELECT flag_key FROM runs WHERE flag_key = 'committed-uncertain'")).length, 1);
  // Test-only resolution after inspecting the exact synthetic idempotency row.
  assert.equal((await query("SELECT request_key FROM api_idempotency WHERE request_key = 'lost'")).length, 1);
  assert.equal(await gate("finish", { id: pending.operations[0].id }), true);
  assert.equal(await gate("open", { generation: 2 }), true);
  const replay = await create(lostBody, "lost");
  assert.equal(replay.status, 201, await replay.clone().text());
  assert.equal((await query("SELECT flag_key FROM runs WHERE flag_key = 'committed-uncertain'")).length, 1);
  assert.equal(await (await post("/__poc/recovery-facts-initialize", { runId: firstRun.runId })).json(), true);
  assert.equal((await post("/__poc/setup-ledger", { runId: firstRun.runId })).status, 200);
  const dispatched = await post(`/v1/runs/${firstRun.runId}/report-jobs`, {}, { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": "async-report" });
  assert.equal(dispatched.status, 202, await dispatched.clone().text());
  const dispatchedJob = await dispatched.json();
  let held = await gate("hold");
  for (let i = 0; held.state === "draining" && i < 40; i++) { await delay(100); held = await gate("status"); }
  // If the hold wins before the runner's child watermark admission, the
  // claimed report remains uncertain instead of being considered drained.
  if (held.state === "draining") {
    assert.deepEqual(held, { state: "draining", generation: 3, active: 1 });
    const outstanding = (await gate("outstanding")).operations;
    assert.equal(outstanding.length, 1);
    assert.deepEqual(outstanding[0].context, { type: "report-job", jobId: dispatchedJob.jobId });
    await stop(); await start(); // Stop the disposable runner before test-only resolution.
    const stoppedJob = JSON.parse((await query(`SELECT record FROM report_jobs WHERE id = '${dispatchedJob.jobId}'`))[0][0]);
    assert.equal(stoppedJob.state, "pending");
    assert.equal(stoppedJob.watermark, null);
    assert.equal(stoppedJob.error, "report_unavailable");
    assert.equal(await gate("open", { generation: 3 }), false);
    const claimed = { id: outstanding[0].id, generation: outstanding[0].generation, jobId: dispatchedJob.jobId };
    assert.equal(await gate("finish", { id: claimed.id }), false);
    // This synthetic assertion follows process termination and inspection; it
    // is not an authorized production resolution mechanism.
    assert.equal(await gate("test-complete-report", claimed), true);
    held = await gate("status");
  }
  assert.deepEqual(held, { state: "held", generation: 3, active: 0 });
  const observedJob = await query(`SELECT record FROM report_jobs WHERE id = '${dispatchedJob.jobId}'`);
  const observedSnapshots = await query("SELECT id FROM report_snapshots ORDER BY id");
  await delay(300);
  assert.deepEqual(await query(`SELECT record FROM report_jobs WHERE id = '${dispatchedJob.jobId}'`), observedJob);
  assert.deepEqual(await query("SELECT id FROM report_snapshots ORDER BY id"), observedSnapshots);
  assert.equal(await gate("open", { generation: 3 }), true);
  const reservedResponse = await post(`/v1/runs/${firstRun.runId}/report-jobs`, {}, { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": "reserved-delayed", "X-Cflag-Test-Fault": "recovery-lost-report-dispatch" });
  assert.equal(reservedResponse.status, 202, await reservedResponse.clone().text());
  const reservedJob = await reservedResponse.json();
  const reserved = await gate("outstanding");
  assert.equal(reserved.operations.length, 1);
  assert.deepEqual(reserved.operations[0].context, { type: "report-job", jobId: reservedJob.jobId });
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 4, active: 1 });
  await stop(); await start();
  assert.equal(await gate("open", { generation: 4 }), false, "undelivered report reservation must survive restart and block reopening");
  const reservedInput = { jobId: reservedJob.jobId, id: reserved.operations[0].id, generation: reserved.operations[0].generation };
  assert.equal((await post("/__poc/recovery-report-reserved", { ...reservedInput, jobId: "00000000-0000-4000-8000-000000000000" })).status, 503, "reservation must be bound to its job");
  assert.equal((await post("/__poc/recovery-report-reserved", reservedInput)).status, 503, "a draining hold denies the later child watermark admission");
  assert.deepEqual(await gate("status"), { state: "draining", generation: 4, active: 1 });
  assert.equal(await gate("finish", { id: reservedInput.id }), false);
  await stop(); await start();
  const deferredJob = JSON.parse((await query(`SELECT record FROM report_jobs WHERE id = '${reservedJob.jobId}'`))[0][0]);
  assert.equal(deferredJob.state, "pending");
  assert.equal(deferredJob.watermark, null);
  assert.equal(deferredJob.error, "report_unavailable");
  assert.equal(await gate("open", { generation: 4 }), false);
  // Local synthetic resolution after the disposable runner has stopped and its
  // job state has been inspected. Production settlement is not established.
  assert.equal(await gate("test-complete-report", reservedInput), true);
  assert.deepEqual(await gate("status"), { state: "held", generation: 4, active: 0 });
  assert.equal((await post("/__poc/recovery-report-reserved", reservedInput)).status, 503, "resolved dispatch cannot be claimed twice");
  assert.equal(await gate("open", { generation: 4 }), true);
  assert.equal((await post("/__poc/recovery-report-reserved", reservedInput)).status, 503, "late dispatch cannot execute after reopening");
  // Simulate a claimed dispatch whose execution has not yet reported a result.
  const raceResponse = await post(`/v1/runs/${firstRun.runId}/report-jobs`, {}, { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": "reserved-in-flight", "X-Cflag-Test-Fault": "recovery-lost-report-dispatch" });
  assert.equal(raceResponse.status, 202, await raceResponse.clone().text());
  const raceJob = await raceResponse.json();
  const raceOperations = await gate("outstanding");
  assert.equal(raceOperations.operations.length, 1);
  const race = { id: raceOperations.operations[0].id, generation: raceOperations.operations[0].generation, jobId: raceJob.jobId };
  assert.equal(await gate("test-complete-report", race), false, "unclaimed dispatch cannot report completion");
  assert.equal(await gate("test-claim-report", race), true);
  assert.equal(await gate("finish", { id: race.id }), false, "generic resolution cannot erase a claimed dispatch");
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 5, active: 1 });
  await stop(); await start();
  assert.equal(await gate("finish", { id: race.id }), false, "claimed dispatch stays protected across restart");
  assert.equal(await gate("open", { generation: 5 }), false);
  assert.equal(await gate("test-complete-report", { ...race, jobId: "00000000-0000-4000-8000-000000000000" }), false);
  assert.equal(await gate("test-complete-report", { ...race, generation: race.generation + 1 }), false);
  // Synthetic runner assertion, not independent proof of settlement.
  assert.equal(await gate("test-complete-report", race), true);
  assert.equal(await gate("test-complete-report", race), false);
  assert.deepEqual(await gate("status"), { state: "held", generation: 5, active: 0 });
  assert.equal(await gate("open", { generation: 5 }), true);
  const invalid = await create({}, "invalid");
  assert.equal(invalid.status, 400);
  const uncertain = await gate("outstanding");
  assert.equal(uncertain.operations.length, 1); assert.equal(uncertain.operations[0].kind, "control");
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 6, active: 1 });
  console.log("PASS local admin hold blocks requests and preserves uncertain control work across restart");
} finally { await stop(); await rm(root, { recursive: true, force: true }); }
