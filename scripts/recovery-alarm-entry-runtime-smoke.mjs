// Exercises a local-only lost response after a partial reconciliation lease
// was committed as released. This does not simulate production authorization.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "cflag-recovery-alarm-entry-"));
const base = "http://127.0.0.1:18817";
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
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18817"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
  const migration = async action => {
    const response = await post("/__poc/recovery-migration", { action, value: action === "arm-fail-on-entry" ? 500 : 1 });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  assert.equal(await migration("arm-fail-on-entry"), true);
  assert.deepEqual(await gate("hold"), { state: "held", generation: 1, active: 0 });
  let observed = false;
  for (let i = 0; i < 50 && !observed; i++) { await delay(100); observed = await migration("alarm-entry-present"); }
  assert.equal(observed, true, "failed entered alarm must persist its local marker");
  assert.equal(await migration("resume"), false);
  assert.equal(await gate("open", { generation: 1 }), false);
  await stop(); await start();
  assert.equal(await migration("alarm-entry-present"), true, "marker must survive runtime restart");
  assert.equal(await migration("resume"), false);
  assert.equal(await gate("open", { generation: 1 }), false);
  console.log("PASS failed catalog alarm entry remains visible across local runtime restart");
} finally { await stop(); await rm(root, { recursive: true, force: true }); }
