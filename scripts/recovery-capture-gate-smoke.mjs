import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "cflag-recovery-capture-"));
const origin = "http://127.0.0.1:18813";
const env = { ...process.env, CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_ENVIRONMENT: "local", CFLAG_PROJECT: "cflag", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "1", CFLAG_RECOVERY_TEST_GATE: "1", CFLAG_PRODUCERS: JSON.stringify(["cflag-fixture", "fixture-second"]) };
for (const key of Object.keys(env)) if ((key.startsWith("CLOUDFLARE_") && key !== "CLOUDFLARE_DEV_REGISTRY_PATH") || key.startsWith("CF_API_")) delete env[key];
let server, output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18813"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", data => output += data);
  server.stderr.on("data", data => output += data);
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await post("recovery-admission", { action: "status" })).ok) return; } catch {}
    await delay(500);
  }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise(resolve => server.once("exit", resolve));
  process.kill(-server.pid, "SIGTERM");
  await done;
  server = undefined;
}
async function post(path, body) {
  return fetch(`${origin}/__poc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function gate(action, args = {}) {
  const response = await post("recovery-admission", { action, ...args });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
const event = id => ({ schemaVersion: 1, eventId: id, occurredAtMs: Date.now(), kind: "exposure", subjectKey: "synthetic-subject", policyRevision: 1, arm: "control" });
async function capture(id, fault, second = false) {
  return post(second ? "capture-second" : "capture", { runId: "poc-full", events: [event(id)], fault });
}
async function factQuery(sql) {
  const response = await fetch(`${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-api-ExperimentFacts/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "facts/cflag/local/poc-full", queries: [{ sql }] }) });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result[0].rows;
}
async function rows() { return factQuery("SELECT seq, event_id FROM facts ORDER BY seq"); }
async function initializeFacts() { return (await post("recovery-facts-initialize", { runId: "poc-full" })).json(); }
try {
  await start();
  assert.deepEqual(await gate("status"), { state: "held", generation: 0, active: 0 });
  assert.equal((await capture("blocked-initially")).status, 503);
  assert.equal(await initializeFacts(), false);
  assert.deepEqual(await factQuery("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name IN ('facts','run_contract','facts_attribution')"), []);
  await stop(); await start();
  assert.equal(await initializeFacts(), false);
  assert.deepEqual(await factQuery("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name IN ('facts','run_contract','facts_attribution')"), []);
  assert.equal(await gate("open", { generation: 0 }), true);
  assert.equal(await (await post("recovery-catalog-initialize", {})).json(), true);
  assert.equal(await initializeFacts(), true);
  assert.equal(await initializeFacts(), true);
  const invalidContext = await post("recovery-admission", { action: "begin", context: { type: "capture", runId: "poc-full", producerId: "cflag-fixture", subjectKey: "must-not-be-stored" } });
  assert.equal(invalidContext.status, 500);
  assert.equal((await gate("status")).active, 0);
  // Older barrier records have no detail row; keep them visible and blocking.
  const legacy = await gate("begin");
  const legacyQuery = await fetch(`${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-recovery-test-RecoveryAdmission/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "recovery/cflag/local", queries: [{ sql: `DELETE FROM recovery_operation_details WHERE id = '${legacy.id}'` }] }) });
  assert.equal(legacyQuery.status, 200, await legacyQuery.clone().text());
  const oldRecord = (await gate("outstanding")).operations[0];
  assert.deepEqual(oldRecord, { id: legacy.id, kind: "capture", generation: null, startedAtMs: null, context: null });
  assert.equal(await gate("finish", { id: legacy.id }), true);
  const leases = [];
  for (let i = 0; i < 3; i++) leases.push(await gate("begin", { context: { type: "capture", runId: "poc-full", producerId: "cflag-fixture" } }));
  const paged = [];
  let after = "";
  do {
    const page = await gate("outstanding", { after, limit: 1 });
    paged.push(...page.operations);
    after = page.next;
  } while (after !== null);
  assert.deepEqual(paged.map(record => record.id).sort(), leases.map(lease => lease.id).sort());
  for (const record of paged) assert.deepEqual(record.context, { type: "capture", runId: "poc-full", producerId: "cflag-fixture" });
  for (const lease of leases) assert.equal(await gate("finish", { id: lease.id }), true);
  const detailQuery = await fetch(`${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-recovery-test-RecoveryAdmission/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "recovery/cflag/local", queries: [{ sql: "SELECT COUNT(*) FROM recovery_operation_details" }] }) });
  assert.equal(detailQuery.status, 200);
  assert.deepEqual((await detailQuery.json()).result[0].rows, [[0]]);
  const first = await (await capture("first")).json();
  assert.equal(first.inserted, 1);
  assert.deepEqual(await rows(), [[1, "first"]]);

  // A transaction interruption is observed as an unknown RPC outcome by the
  // wrapper, even though this test can independently inspect its rollback.
  assert.equal((await capture("uncertain", "before_commit")).status, 503);
  assert.deepEqual(await rows(), [[1, "first"]]);
  const pending = await gate("outstanding");
  assert.equal(pending.operations.length, 1);
  assert.equal(pending.operations[0].kind, "capture");
  assert.equal(pending.operations[0].generation, 0);
  assert(Number.isSafeInteger(pending.operations[0].startedAtMs));
  assert.deepEqual(pending.operations[0].context, { type: "capture", runId: "poc-full", producerId: "cflag-fixture" });
  await factQuery("DROP INDEX facts_attribution");
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 1, active: 1 });
  assert.equal((await capture("blocked-draining")).status, 503);
  assert.equal(await gate("open", { generation: 1 }), false);
  await stop();
  await start();
  assert.deepEqual(await gate("status"), { state: "draining", generation: 1, active: 1 });
  assert.deepEqual(await gate("outstanding"), pending);
  assert.deepEqual(await rows(), [[1, "first"]]);
  assert.equal(await initializeFacts(), false);
  assert.deepEqual(await factQuery("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'facts_attribution'"), []);
  // This release is test-only: the rollback was inspected above. A production
  // operator must reconcile the effect before resolving an outstanding lease.
  assert.equal(await gate("finish", { id: pending.operations[0].id }), true);
  assert.deepEqual(await gate("status"), { state: "held", generation: 1, active: 0 });
  assert.equal((await capture("blocked-held")).status, 503);
  assert.equal(await gate("open", { generation: 0 }), false);
  assert.equal(await gate("open", { generation: 1 }), true);
  assert.equal(await initializeFacts(), true);
  assert.deepEqual(await factQuery("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'facts_attribution'"), [["facts_attribution"]]);
  assert.equal((await (await capture("second", undefined, true)).json()).inserted, 1);
  assert.deepEqual(await rows(), [[1, "first"], [2, "second"]]);
  assert.deepEqual(await gate("hold"), { state: "held", generation: 2, active: 0 });
  const blockedSecond = await capture("blocked-second", undefined, true);
  assert(blockedSecond.status >= 500);
  assert.deepEqual(await rows(), [[1, "first"], [2, "second"]]);
  console.log("PASS local service-bound capture respects held and draining admission, and uncertain work survives restart");
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
