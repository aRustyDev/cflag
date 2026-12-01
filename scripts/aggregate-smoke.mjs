import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const state = await mkdtemp(join(tmpdir(), "cflag-aggregate-"));
const origin = "http://127.0.0.1:18791";
const explorer = `${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces`;
const env = { ...process.env, CFLAG_STATE_DIR: state, CFLAG_TEST_FAULTS: "1" };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server;
let output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18791"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", (data) => { output += data; });
  server.stderr.on("data", (data) => { output += data; });
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await fetch(`${origin}/__poc/smoke`)).ok) return; } catch {}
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
async function capture(runId, events, expectedStatus = 200) {
  const response = await fetch(`${origin}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId, events }) });
  assert.equal(response.status, expectedStatus, await response.clone().text());
  return response.json();
}
async function aggregate(asOfMs, maxSequence, runId = "poc-full", status = 200) {
  const response = await fetch(`${origin}/__poc/aggregate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId, asOfMs, maxSequence }) });
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
}
const day = 86400000;
const cutoff = Date.now();
const base = cutoff - 2 * day;
const exposure = (id, subject, arm, time) => ({ schemaVersion: 1, eventId: id, occurredAtMs: time, kind: "exposure", subjectKey: subject, policyRevision: 1, arm });
const outcome = (id, subject, time) => ({ schemaVersion: 1, eventId: id, occurredAtMs: time, kind: "outcome", subjectKey: subject, policyRevision: 1, conversionEvent: "converted" });
try {
  await start();
  const empty = await aggregate(cutoff, 0);
  assert.deepEqual(empty.aggregate, { schemaVersion: 1, control: { assigned: 0, mature: 0, converted: 0 }, treatment: { assigned: 0, mature: 0, converted: 0 }, crossoverSubjects: 0 });
  const events = [exposure("c1", "control-user", "control", base), exposure("c2", "control-user", "control", base + 1), exposure("t1", "treatment-user", "treatment", base), outcome("t2", "treatment-user", base + 1), outcome("t3", "treatment-user", base + 2), outcome("c3", "control-user", base + day)];
  const receipt = await capture("poc-full", events);
  assert.equal(receipt.inserted, 6);
  assert.equal(receipt.duplicates, 0);
  assert.equal(receipt.receipts.length, 6);
  const pinned = await aggregate(cutoff, 6);
  assert.deepEqual(pinned.aggregate, { schemaVersion: 1, control: { assigned: 1, mature: 1, converted: 0 }, treatment: { assigned: 1, mature: 1, converted: 1 }, crossoverSubjects: 0 });
  assert.deepEqual(await aggregate(cutoff, 6), pinned);
  console.log("PASS assigned, mature, conversion, repeated exposure and exclusive boundary");
  await capture("poc-full", [exposure("cross", "control-user", "treatment", base + 1)]);
  assert.deepEqual(await aggregate(cutoff, 6), pinned);
  const advanced = await aggregate(cutoff, 7);
  assert.equal(advanced.aggregate.crossoverSubjects, 1);
  assert.equal(advanced.aggregate.control.assigned, 1);
  console.log("PASS pinned watermark and distinct crossover");
  await capture("poc-partial", [exposure("later", "order", "treatment", base + 5), exposure("earlier", "order", "control", base), exposure("tie1", "tie", "treatment", base), exposure("tie2", "tie", "control", base)]);
  const order = await aggregate(cutoff, 4, "poc-partial");
  assert.deepEqual(order.aggregate, { schemaVersion: 1, control: { assigned: 1, mature: 1, converted: 0 }, treatment: { assigned: 1, mature: 1, converted: 0 }, crossoverSubjects: 2 });
  await aggregate(cutoff, -1, "poc-full", 400);
  await aggregate(cutoff, 0, "unknown", 404);
  console.log("PASS first-exposure ordering, tie-break, and private report RPC");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await rm(state, { recursive: true, force: true });
}
