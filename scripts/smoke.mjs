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
let launch = 0;
async function start(state, seeded = true) {
  const args = seeded ? ["scripts/dev.mjs", "--port", "18787"] : ["node_modules/cf/bin/cf", "dev", "--", "--port", "18787"];
  server = spawn(process.execPath, args, {
    env: { ...env, CFLAG_STATE_DIR: state, CLOUDFLARE_DEV_REGISTRY_PATH: join(root, `registry-${launch++}`) }, stdio: ["ignore", "pipe", "pipe"], detached: true,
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
  assert.doesNotMatch(fixtureConfig, /CATALOG|FACTS/);
  assert.match(fixtureConfig, /FixtureOperations: exports\.durableObject/);
  assert.match(config, /name: "cflag-report"[\s\S]*?workersDev: false[\s\S]*?previewUrls: false/);
  const { apiWorker, reportWorker } = await import("../cloudflare.config.ts");
  for (const worker of [apiWorker, reportWorker]) {
    assert.equal(worker.workersDev, false);
    assert.equal(worker.previewUrls, false);
    assert.equal(worker.domains?.length ?? 0, 0);
    assert.equal(worker.triggers?.filter((trigger) => trigger.type === "fetch").length ?? 0, 0);
  }
  await start(join(root, "empty"), false);
  const baseline = await fetch("http://127.0.0.1:18787/__poc/assignment", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: "synthetic-user", coveragePct: 100 }),
  });
  assert.equal(baseline.status, 200);
  const emptyDecision = await baseline.json();
  assert.equal(emptyDecision.experience, "baseline");
  assert.equal(emptyDecision.enrollment, null);
  console.log("PASS unseeded Flagship defaults to baseline");
  await stop();
  await start(join(root, "first"));
  let result = await read();
  assert.equal(result.flag.value.state, "seeded");
  assert.equal(result.flag.variant, "seeded");
  console.log("PASS fresh startup and local Flagship seed");
  checkStorage(result, null);
  const normalCapture = await fetch("http://127.0.0.1:18787/__poc/capture", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ runId: "poc-full", fault: "before_commit", events: [{ schemaVersion: 1, eventId: "fault-disabled", occurredAtMs: Date.now(), kind: "exposure", subjectKey: "synthetic", policyRevision: 1, arm: "control" }] }),
  });
  assert.equal(normalCapture.status, 200);
  assert.equal((await normalCapture.json()).inserted, 1);
  console.log("PASS scoped DO bindings, fixture isolation and disabled fault injection");
  const scheduledTime = 1800000000000;
  const cron = "*/15 * * * *";
  let invocation;
  for (let attempt = 0; attempt < 20; attempt++) {
    invocation = await fetch("http://127.0.0.1:18787/cdn-cgi/local/explorer/api/local/scheduled?worker=cflag-report", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cron, scheduled_time: scheduledTime }),
    });
    if (invocation.status !== 502) break;
    await delay(250);
  }
  assert.equal(invocation.status, 200, await invocation.clone().text());
  const dispatch = await invocation.json();
  assert.equal(dispatch.result.outcome, "ok");
  result = await read();
  assert.deepEqual(JSON.parse(result.storage.catalog), { cron, scheduledTime });
  console.log("PASS scheduled handler invoked on private report Worker");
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
