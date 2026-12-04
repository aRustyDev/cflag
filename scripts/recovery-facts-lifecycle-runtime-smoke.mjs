// Local Workers-only direct DO lifecycle admission and failure-window check.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "cflag-lifecycle-recovery-"));
const base = "http://127.0.0.1:18819";
const env = { ...process.env, CFLAG_STATE_DIR: join(root, "state"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "1", CFLAG_RECOVERY_TEST_GATE: "1", CFLAG_PRODUCERS: JSON.stringify(["cflag-fixture"]) };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server, output = "", launch = 0;
async function post(path, body) { return fetch(`${base}/__poc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
async function gate(action, args = {}) { const response = await post("recovery-admission", { action, ...args }); assert.equal(response.status, 200, await response.clone().text()); return response.json(); }
async function query(runId, sql) {
  const response = await fetch(`${base}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-api-ExperimentFacts/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: `facts/cflag/local/${runId}`, queries: [{ sql }] }) });
  assert.equal(response.status, 200, await response.clone().text()); return (await response.json()).result[0].rows;
}
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18819"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", data => output += data); server.stderr.on("data", data => output += data);
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await post("recovery-admission", { action: "status" })).ok) return; } catch {}
    await delay(500);
  }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() { if (!server || server.exitCode !== null) return; const done = new Promise(resolve => server.once("exit", resolve)); process.kill(-server.pid, "SIGTERM"); await done; server = undefined; }
async function lifecycle(runId, action, operationId, fault) { return post("recovery-facts-lifecycle", { runId, action, revision: 2, operationId, ...(fault ? { fault } : {}) }); }
try {
  await start();
  assert.equal(await gate("open", { generation: 0 }), true);
  for (const runId of ["poc-full", "poc-partial"]) {
    assert.equal(await (await post("recovery-facts-initialize", { runId })).json(), true);
    const event = { schemaVersion: 1, eventId: `event-${runId}`, occurredAtMs: Date.now(), kind: "exposure", subjectKey: "synthetic-subject", policyRevision: 1, arm: "control" };
    const capture = await post("capture", { runId, events: [event] });
    assert.equal(capture.status, 200, await capture.clone().text());
    assert.equal((await capture.json()).inserted, 1);
  }
  assert.deepEqual(await gate("hold"), { state: "held", generation: 1, active: 0 });
  assert.equal((await lifecycle("poc-full", "pause", "held-op")).status, 503);
  assert.deepEqual(await query("poc-full", "SELECT * FROM lifecycle_gate_events"), []);
  await stop(); await start();
  assert.equal((await lifecycle("poc-full", "pause", "held-op")).status, 503);
  assert.deepEqual(await query("poc-full", "SELECT * FROM lifecycle_gate_events"), []);
  assert.equal(await gate("open", { generation: 1 }), true);
  const active = lifecycle("poc-full", "pause", "pause-op", "delay-after-admission");
  let pending;
  for (let i = 0; i < 40; i++) { pending = (await gate("outstanding")).operations; if (pending.length) break; await delay(25); }
  assert.equal(pending?.length, 1);
  assert.equal(pending[0].context.type, "facts-lifecycle");
  assert.equal(pending[0].context.operationId, "pause-op");
  assert.equal(pending[0].context.action, "pause");
  assert.equal(pending[0].context.revision, 2);
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 2, active: 1 });
  assert.equal(await gate("open", { generation: 2 }), false);
  assert.deepEqual(await query("poc-full", "SELECT action FROM lifecycle_gate_events"), []);
  const result = await active;
  assert.equal(result.status, 200, await result.clone().text());
  assert.equal((await result.json()).state, "paused");
  assert.deepEqual(await query("poc-full", "SELECT action FROM lifecycle_gate_events"), [["pause"]]);
  assert.deepEqual(await gate("status"), { state: "held", generation: 2, active: 0 });
  await stop(); await start();
  assert.deepEqual(await query("poc-full", "SELECT state,revision FROM lifecycle_gate"), [["paused", 2]]);
  assert.equal(await gate("open", { generation: 2 }), true);
  assert.equal((await lifecycle("poc-partial", "stop", "stop-op", "fail-after-sync")).status, 503);
  assert.deepEqual(await query("poc-partial", "SELECT state,revision FROM lifecycle_gate"), [["stopped", 2]]);
  const uncertain = await gate("outstanding");
  assert.equal(uncertain.operations.length, 1);
  assert.equal(uncertain.operations[0].context.type, "facts-lifecycle");
  assert.equal(uncertain.operations[0].context.operationId, "stop-op");
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 3, active: 1 });
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), uncertain);
  assert.deepEqual(await query("poc-partial", "SELECT state,revision FROM lifecycle_gate"), [["stopped", 2]]);
  assert.equal(await gate("open", { generation: 3 }), false);
  // Local synthetic resolution follows shutdown and inspection, not production authority.
  assert.equal(await gate("finish", { id: uncertain.operations[0].id }), true);
  assert.deepEqual(await gate("status"), { state: "held", generation: 3, active: 0 });
  console.log("PASS direct facts lifecycle admission blocks held work, drains in-flight mutations and preserves uncertain work across restart (local Workers)");
} finally { await stop(); await rm(root, { recursive: true, force: true }); }
