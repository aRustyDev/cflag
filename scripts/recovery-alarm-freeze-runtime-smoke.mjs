// Disposable local Workers test of a catalog-local alarm freeze and rearm.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const root = await mkdtemp(join(tmpdir(), "cflag-alarm-freeze-"));
const base = "http://127.0.0.1:18821";
const env = { ...process.env, CFLAG_STATE_DIR: join(root, "state"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_RECOVERY_TEST_GATE: "1" };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server, output = "", launch = 0;
async function post(path, body) { return fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
async function gate(action, args = {}) { const response = await post("/__poc/recovery-admission", { action, ...args }); assert.equal(response.status, 200, await response.clone().text()); return response.json(); }
async function migration(action, value = 0) { const response = await post("/__poc/recovery-migration", { action, value }); assert.equal(response.status, 200, await response.clone().text()); return response.json(); }
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18821"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", data => output += data); server.stderr.on("data", data => output += data);
  for (let i = 0; i < 120; i++) { if (server.exitCode !== null) throw new Error(`Server exited: ${output}`); try { if ((await post("/__poc/recovery-admission", { action: "status" })).ok) return; } catch {} await delay(500); }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() { if (!server || server.exitCode !== null) return; const done = new Promise(resolve => server.once("exit", resolve)); process.kill(-server.pid, "SIGTERM"); await done; server = undefined; }
try {
  await start();
  assert.equal(await gate("open", { generation: 0 }), true);
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), true);
  assert.equal(await migration("arm", 60000), true);
  const intent = await gate("deferred-catalog"); assert(intent);
  assert.deepEqual(await gate("hold"), { state: "held", generation: 1, active: 0 });
  const reconcile = migration("resume-delay-completion", 1);
  let frozen = false;
  for (let i = 0; i < 80 && !frozen; i++) { await delay(25); frozen = await migration("alarm-frozen"); }
  assert.equal(frozen, true);
  assert.deepEqual(await gate("status"), { state: "draining", generation: 1, active: 1 });
  assert.equal(await migration("fire-frozen-alarm"), true);
  assert.equal(await migration("alarm-frozen-fired"), true);
  assert.equal(await gate("open", { generation: 1 }), false);
  assert.equal(await reconcile, true);
  assert.equal(await migration("alarm-frozen"), true);
  assert.equal(await migration("alarm-frozen-fired"), true);
  assert.equal(await migration("thaw"), false, "held gate must deny thaw");
  await stop(); await start();
  assert.equal(await migration("alarm-frozen"), true);
  assert.equal(await migration("alarm-frozen-fired"), true);
  assert.equal(await gate("open", { generation: 1 }), true);
  const thawed = await Promise.all([migration("thaw"), migration("thaw")]);
  assert.deepEqual(thawed.sort(), [false, true], "concurrent callers cannot both remove the freeze");
  assert.equal(await migration("alarm-frozen"), false);
  assert.equal(await migration("alarm-frozen-fired"), false);
  const rearm = await gate("deferred-catalog"); assert(rearm && rearm.revision > intent.revision);
  assert.equal(await migration("thaw"), false, "repeat thaw must not schedule again");
  console.log("PASS catalog freeze fences overlapping alarm and persists rearm obligation across restart (local Workers)");
} finally { await stop(); await rm(root, { recursive: true, force: true }); }
