// Exercises a local-only lost response after a partial reconciliation lease
// was committed as released. This does not simulate production authorization.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "cflag-recovery-alarm-release-"));
const base = "http://127.0.0.1:18816";
const env = { ...process.env, CFLAG_STATE_DIR: join(root, "state"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_RECOVERY_TEST_GATE: "1" };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server, output = "", launch = 0;
async function post(path, body) {
  return fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function gate(action, args = {}) {
  const response = await post("/__poc/recovery-admission", { action, ...args });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
async function query(sql) {
  const response = await post("/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-api-ExperimentCatalog/query", { durable_object_name: "catalog/cflag/local", queries: [{ sql }] });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result[0].rows;
}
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
try {
  await start();
  assert.equal(await gate("open", { generation: 0 }), true);
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), true);
  await query("DELETE FROM report_migrations");
  await query(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < 105) INSERT INTO report_jobs(id, dedupe_key, record) SELECT printf('fixture-%03d', x), NULL, '{"state":"pending"}' FROM n`);
  assert.equal(await (await post("/__poc/recovery-migration", { action: "arm", value: 60000 })).json(), true);
  assert.deepEqual(await gate("hold"), { state: "held", generation: 1, active: 0 });
  const intent = await gate("deferred-catalog");
  assert(intent?.revision >= 1);
  const failed = await post("/__poc/recovery-migration", { action: "resume-fail-after-release", value: 1 });
  assert.equal(failed.status, 500, "test fault must hide the committed partial result");
  assert.deepEqual(await gate("status"), { state: "held", generation: 1, active: 0 });
  assert.deepEqual(await gate("deferred-catalog"), intent);
  assert.equal(await gate("open", { generation: 1 }), false, "intent must hold after release response is lost");
  const progress = await query("SELECT last_id FROM report_migration_progress");
  assert.equal(progress.length, 1);
  await stop(); await start();
  assert.deepEqual(await gate("deferred-catalog"), intent);
  assert.deepEqual(await query("SELECT last_id FROM report_migration_progress"), progress);
  assert.equal(await gate("open", { generation: 1 }), false);
  const next = await post("/__poc/recovery-migration", { action: "resume", value: 1 });
  assert.equal(next.status, 200); assert.equal(await next.json(), false);
  assert.equal(await gate("open", { generation: 1 }), false);
  const final = await post("/__poc/recovery-migration", { action: "resume", value: 1 });
  assert.equal(final.status, 200); assert.equal(await final.json(), true);
  assert.equal((await query("SELECT name FROM report_migrations")).length, 1);
  assert.equal(await gate("deferred-catalog"), null);
  assert.deepEqual(await gate("status"), { state: "held", generation: 1, active: 0 });
  console.log("PASS partial alarm reconciliation preserves deferred intent after a lost release response and restart (local Workers)");
} finally { await stop(); await rm(root, { recursive: true, force: true }); }
