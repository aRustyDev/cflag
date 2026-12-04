import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "cflag-recovery-fixture-"));
const base = "http://127.0.0.1:18816";
const config = { flagKey: "cflag-poc-full", runId: "poc-full", policyRevision: 1, startsAtMs: 0, endsAtMs: 4102444800000, coveragePct: 100, conversionEvent: "converted", project: "cflag", environment: "local" };
const env = { ...process.env, CFLAG_STATE_DIR: join(root, "state"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "1", CFLAG_RECOVERY_TEST_GATE: "1", CFLAG_MANAGED_RUN: JSON.stringify(config) };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server, output = "", launch = 0;
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18816"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
async function query(namespace, object, sql) {
  const response = await post(`/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/${namespace}/query`, { durable_object_name: object, queries: [{ sql }] });
  assert.equal(response.status, 200, await response.clone().text()); return (await response.json()).result[0].rows;
}
const fixtureQuery = sql => query("cflag-fixture-FixtureOperations", "cflag/local", sql);
const catalogQuery = sql => query("cflag-api-ExperimentCatalog", "catalog/cflag/local", sql);
const initFixture = async () => (await post("/__poc/recovery-fixture-initialize", {})).json();
const managed = (operationId, headers = {}) => post("/__managed/experience", { operationId }, headers);
const poc = operationId => post("/__poc/experience", { operationId, userId: "synthetic-user", coveragePct: 100 });
const managedConversion = operationId => post("/__managed/conversion", { operationId, experienceOperationId: "first" });
const pocConversion = operationId => post("/__poc/conversion", { operationId, experienceOperationId: "poc-first" });
try {
  await start();
  assert.equal((await managed("held-managed")).status, 503);
  assert.equal((await poc("held-poc")).status, 503);
  assert.equal(await initFixture(), false);
  assert.deepEqual(await fixtureQuery("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'"), []);
  await stop(); await start();
  assert.equal(await initFixture(), false);
  assert.deepEqual(await fixtureQuery("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'"), []);
  assert.equal(await gate("open", { generation: 0 }), true);
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), true);
  assert.equal(await (await post("/__poc/recovery-facts-initialize", { runId: "poc-full" })).json(), true);
  assert.equal(await initFixture(), true); assert.equal(await initFixture(), true);
  const first = await managed("first");
  assert.equal(first.status, 200, await first.clone().text());
  const firstBody = await first.json();
  assert.equal(firstBody.record.decision.reason, "missing_identity");
  const conversion = await managedConversion("conversion-first");
  assert.equal(conversion.status, 200, await conversion.clone().text());
  assert.equal((await conversion.json()).record.captureStatus, "not_enrolled");
  const pocResponse = await poc("poc-first");
  assert.equal(pocResponse.status, 200, await pocResponse.clone().text());
  const pocOutcome = await pocConversion("poc-conversion");
  assert.equal(pocOutcome.status, 200, await pocOutcome.clone().text());
  const fixtureBefore = await fixtureQuery("SELECT id, effect FROM operations ORDER BY id");
  const catalogBefore = await catalogQuery("SELECT operation_id, completed FROM fixture_operations ORDER BY operation_id");
  assert.deepEqual(fixtureBefore, [["conversion-first", 1], ["first", 1]]);
  assert.deepEqual(catalogBefore, [["poc-conversion", 1], ["poc-first", 1]]);
  assert.deepEqual(await gate("hold"), { state: "held", generation: 1, active: 0 });
  assert.equal((await managed("blocked-managed")).status, 503);
  assert.equal((await poc("blocked-poc")).status, 503);
  assert.equal((await managedConversion("blocked-managed-conversion")).status, 503);
  assert.equal((await pocConversion("blocked-poc-conversion")).status, 503);
  assert.deepEqual(await fixtureQuery("SELECT id, effect FROM operations ORDER BY id"), fixtureBefore);
  assert.deepEqual(await catalogQuery("SELECT operation_id, completed FROM fixture_operations ORDER BY operation_id"), catalogBefore);
  assert.equal(await gate("open", { generation: 1 }), true);
  const lost = await managed("uncertain", { "X-Cflag-Test-Fault": "recovery-lost-fixture-result" });
  assert(lost.status >= 500);
  assert.deepEqual(await fixtureQuery("SELECT id, effect FROM operations WHERE id = 'uncertain'"), [["uncertain", 1]]);
  const pending = await gate("outstanding");
  assert.equal(pending.operations.length, 1); assert.equal(pending.operations[0].kind, "control");
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 2, active: 1 });
  assert.equal((await managed("draining")).status, 503);
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), pending);
  assert.equal(await initFixture(), false);
  assert.deepEqual(await fixtureQuery("SELECT id, effect FROM operations WHERE id = 'uncertain'"), [["uncertain", 1]]);
  // Test-only resolution follows inspection of the exact synthetic operation.
  assert.equal(await gate("finish", { id: pending.operations[0].id }), true);
  assert.equal(await gate("open", { generation: 2 }), true);
  const replay = await managed("uncertain");
  assert.equal(replay.status, 200, await replay.clone().text());
  assert.equal((await replay.json()).record.decision.reason, "missing_identity");
  assert.equal((await fixtureQuery("SELECT id FROM operations WHERE id = 'uncertain'")).length, 1);
  const factsBefore = await query("cflag-api-ExperimentFacts", "facts/cflag/local/poc-full", "SELECT COUNT(*) FROM facts");
  const interrupted = await post("/__managed/experience", { operationId: "nested-interruption", userId: "synthetic-enrolled" }, { "X-Cflag-Test-Fault": "before_commit" });
  assert.equal(interrupted.status, 503, await interrupted.clone().text());
  const nested = await gate("outstanding");
  assert.deepEqual(nested.operations.map(operation => operation.kind).sort(), ["capture", "capture", "control"]);
  assert(nested.operations.some(operation => operation.context?.type === "facts-append"));
  assert.deepEqual(await query("cflag-api-ExperimentFacts", "facts/cflag/local/poc-full", "SELECT COUNT(*) FROM facts"), factsBefore);
  assert.deepEqual(await fixtureQuery("SELECT effect FROM operations WHERE id = 'nested-interruption'"), [[0]]);
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 3, active: 3 });
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), nested);
  for (const operation of nested.operations) assert.equal(await gate("finish", { id: operation.id }), true);
  assert.equal(await gate("open", { generation: 3 }), true);
  const retry = await post("/__managed/experience", { operationId: "nested-interruption", userId: "synthetic-enrolled" });
  assert.equal(retry.status, 200, await retry.clone().text());
  const retried = await retry.json();
  assert.equal(retried.receipt.ok, true); assert.equal(retried.receipt.inserted, 1);
  const replayed = await (await post("/__managed/experience", { operationId: "nested-interruption", userId: "synthetic-enrolled" })).json();
  assert.deepEqual(replayed.receipt.receipts, retried.receipt.receipts);
  assert.equal(replayed.receipt.duplicates, 1);
  assert.deepEqual(await fixtureQuery("SELECT effect FROM operations WHERE id = 'nested-interruption'"), [[1]]);
  assert.deepEqual(await query("cflag-api-ExperimentFacts", "facts/cflag/local/poc-full", "SELECT COUNT(*) FROM facts"), [[factsBefore[0][0] + 1]]);
  const invalid = await post("/__managed/experience", {});
  assert.equal(invalid.status, 400);
  assert.equal((await gate("outstanding")).operations.length, 1);
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 4, active: 1 });
  console.log("PASS local fixture operations honor admission and preserve uncertain work across restart");
} finally { await stop(); await rm(root, { recursive: true, force: true }); }
