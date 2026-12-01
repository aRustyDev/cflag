import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "cflag-topology-"));
const url = "http://127.0.0.1:18787/__poc/smoke";
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
}
let server;
let output = "";
async function start(state) {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18787"], {
    env: { ...env, CFLAG_STATE_DIR: state }, stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  server.stdout.on("data", (data) => { output += data; });
  server.stderr.on("data", (data) => { output += data; });
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await fetch(url)).ok) return; } catch {}
    await delay(500);
  }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise((resolve) => server.once("exit", resolve));
  process.kill(-server.pid, "SIGTERM");
  await exited;
  server = undefined;
}
async function read() {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  return response.json();
}
function checkStorage(result, marker) {
  assert.equal(result.storage.catalogName, "catalog/cflag/local");
  assert.equal(result.storage.factsName, "facts/cflag/local/topology-smoke");
  assert.deepEqual([result.storage.catalog, result.storage.facts, result.storage.report.catalog, result.storage.report.facts], [marker, marker, marker, marker]);
}
try {
  const config = await readFile("cloudflare.config.ts", "utf8");
  const fixtureConfig = config.slice(config.indexOf("export default defineConfig"));
  assert.match(fixtureConfig, /FLAGS: bindings\.flagship/);
  assert.match(fixtureConfig, /CFLAG_CAPTURE: bindings\.worker/);
  assert.doesNotMatch(fixtureConfig, /durableObject|CATALOG|FACTS/);
  assert.match(config, /name: "cflag-report"[\s\S]*?workersDev: false[\s\S]*?previewUrls: false/);
  await start(join(root, "first"));
  let result = await read();
  assert.equal(result.flag.value.state, "seeded");
  assert.equal(result.flag.variant, "seeded");
  console.log("PASS fresh startup and local Flagship seed");
  checkStorage(result, null);
  console.log("PASS scoped DO bindings and fixture isolation");
  const marker = crypto.randomUUID();
  const write = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ marker }) });
  assert.equal(write.status, 200);
  checkStorage(await read(), marker);
  console.log("PASS named Capture and private ReportRunner RPC");
  await stop();
  await start(join(root, "first"));
  checkStorage(await read(), marker);
  await stop();
  await start(join(root, "second"));
  checkStorage(await read(), null);
  console.log("PASS persistent SQLite and isolated state directory");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
