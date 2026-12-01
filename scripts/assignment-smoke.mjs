import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import runs from "../workers/fixture/runs.json" with { type: "json" };

const state = await mkdtemp(join(tmpdir(), "cflag-assignment-"));
const appId = "0000000000000000000000000000cf10";
const cf = resolve("node_modules/.bin/cf");
const endpoint = "http://127.0.0.1:18788/__poc/assignment";
const env = { ...process.env, CFLAG_STATE_DIR: state };
for (const key of Object.keys(env)) {
  if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
}
let server;
let output = "";
function command(args) {
  const result = spawnSync(cf, [...args, "--local", "--persist-to", state], { env, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`cf failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18788"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", (data) => { output += data; });
  server.stderr.on("data", (data) => { output += data; });
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await fetch("http://127.0.0.1:18788/__poc/smoke")).ok) return; } catch {}
    await delay(500);
  }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise((resolveExit) => server.once("exit", resolveExit));
  process.kill(-server.pid, "SIGTERM");
  await exited;
  server = undefined;
}
async function evaluate(userId, coveragePct) {
  const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId, coveragePct }) });
  assert.equal(response.status, 200);
  return response.json();
}
try {
  await start();
  for (const run of Object.values(runs)) {
    const flag = command(["flagship", "apps", "flags", "get", run.flagKey, "--app-id", appId]);
    assert.equal(flag.default_variation, "excluded");
    assert.deepEqual(flag.rules.map(({ priority, serve_variation, rollout }) => ({ priority, serve_variation, rollout })), [
      { priority: 1, serve_variation: "control", rollout: { percentage: run.coveragePct / 2, attribute: "targetingKey" } },
      { priority: 2, serve_variation: "treatment", rollout: { percentage: run.coveragePct, attribute: "targetingKey" } },
    ]);
  }
  console.log("PASS local definitions use ordered cumulative rollout rules");
  const results = {};
  for (const coverage of [100, 40]) {
    const decisions = [];
    for (let i = 0; i < 128; i++) {
      const result = await evaluate(`user-${i}`, coverage);
      decisions.push(result);
      if (result.enrollment) {
        assert.equal(result.enrollment.runId, runs[coverage].runId);
        assert.equal(result.enrollment.policyRevision, runs[coverage].policyRevision);
        assert.equal(result.enrollment.arm, result.experience);
      } else assert.equal(result.experience, "baseline");
    }
    const experiences = new Set(decisions.map((item) => item.experience));
    assert(experiences.has("control"), `missing control: ${JSON.stringify(decisions[0])}`);
    assert(experiences.has("treatment"));
    assert.equal(experiences.has("baseline"), coverage === 40);
    results[coverage] = decisions;
  }
  const expected = createHmac("sha256", "cflag-local-fixture-key").update(JSON.stringify(["cflag", "local", "user-0"])).digest("hex");
  assert.equal(results[100][0].enrollment.subjectKey, expected);
  assert.equal((await evaluate(undefined, 100)).enrollment, null);
  console.log("PASS full and partial coverage, scoped HMAC, and excluded baseline");
  await stop();
  await start();
  for (const coverage of [100, 40]) {
    for (let i = 0; i < 128; i++) assert.deepEqual(await evaluate(`user-${i}`, coverage), results[coverage][i]);
  }
  console.log("PASS repeat assignment after restart");
  await stop();
  const run = runs[100];
  const flag = command(["flagship", "apps", "flags", "get", run.flagKey, "--app-id", appId]);
  for (const variant of Object.values(flag.variations)) variant.policyRevision = 999;
  command(["flagship", "apps", "flags", "update", run.flagKey, "--app-id", appId, "--body", JSON.stringify({ key: flag.key, enabled: flag.enabled, default_variation: flag.default_variation, variations: flag.variations, rules: flag.rules })]);
  await start();
  const mismatch = await evaluate("user-0", 100);
  assert.equal(mismatch.experience, "baseline");
  assert.equal(mismatch.enrollment, null);
  console.log("PASS mismatched revision falls back without enrollment");
  await stop();
  for (const variant of Object.values(flag.variations)) variant.policyRevision = run.policyRevision;
  flag.variations.control.arm = "treatment";
  command(["flagship", "apps", "flags", "update", run.flagKey, "--app-id", appId, "--body", JSON.stringify({ key: flag.key, enabled: flag.enabled, default_variation: flag.default_variation, variations: flag.variations, rules: flag.rules })]);
  await start();
  const controlIndex = results[100].findIndex((decision) => decision.experience === "control");
  const wrongArm = await evaluate(`user-${controlIndex}`, 100);
  assert.equal(wrongArm.experience, "baseline");
  assert.equal(wrongArm.enrollment, null);
  await stop();
  flag.variations.control.arm = "control";
  command(["flagship", "apps", "flags", "update", run.flagKey, "--app-id", appId, "--body", JSON.stringify({ key: flag.key, enabled: false, default_variation: flag.default_variation, variations: flag.variations, rules: flag.rules })]);
  await start();
  const disabled = await evaluate("user-0", 100);
  assert.equal(disabled.experience, "baseline");
  assert.equal(disabled.enrollment, null);
  assert.notEqual(disabled.reason, "SPLIT");
  console.log("PASS mismatched variant and unsupported non-SPLIT evaluation fall back");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await rm(state, { recursive: true, force: true });
}
