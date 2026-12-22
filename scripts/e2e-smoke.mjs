import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const state = await mkdtemp(join(tmpdir(), "cflag-e2e-"));
const origin = "http://127.0.0.1:18792";
const explorer = `${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces`;
const env = { ...process.env, CFLAG_STATE_DIR: state, CFLAG_TEST_FAULTS: "1" };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server;
let output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18792"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
async function objects() {
  const response = await fetch(`${explorer}/cflag-api-ExperimentFacts/objects`);
  assert.equal(response.status, 200);
  return (await response.json()).result;
}
async function rows(runId) {
  const response = await fetch(`${explorer}/cflag-api-ExperimentFacts/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: `facts/cflag/local/${runId}`, queries: [{ sql: "SELECT seq, producer_id, event_id, kind, subject_key, policy_revision, arm, conversion_event FROM facts ORDER BY seq" }] }) });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result[0].rows;
}
// Local caller spans share an opaque scenario ID. Never export operation
// keys, experiment IDs, subjects, request bodies or response text.
const trace = crypto.randomUUID();
let sequence = 0;
async function post(path, body, status = 200) {
  assert.ok(["assignment", "experience", "conversion", "aggregate"].includes(path));
  const start = performance.now();
  const response = await fetch(`${origin}/__poc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(response.status, status, await response.clone().text());
  const result = status === 200 ? await response.json() : null;
  console.log(JSON.stringify({ event: "fulcrum.local.experience", trace, sequence: ++sequence,
    step: path, status: response.status, elapsedMs: performance.now() - start,
    receipt: result?.receipt?.duplicates === 1 ? "duplicate" : result?.receipt?.inserted === 1 ? "insert" : "none" }));
  return result;
}
async function report(cutoff, watermark) {
  return post("aggregate", { runId: "poc-partial", asOfMs: cutoff, maxSequence: watermark });
}
try {
  await start();
  const users = {};
  for (let i = 0; i < 200 && Object.keys(users).length < 3; i++) {
    const userId = `synthetic-${i}`;
    const result = await post("assignment", { userId, coveragePct: 40 });
    users[result.experience] ??= userId;
  }
  assert(users.control && users.treatment && users.baseline);
  const control = await post("experience", { operationId: "control-op", userId: users.control, coveragePct: 40 });
  const treatment = await post("experience", { operationId: "treatment-op", userId: users.treatment, coveragePct: 40 });
  const excluded = await post("experience", { operationId: "excluded-op", userId: users.baseline, coveragePct: 40 });
  assert.equal(control.record.decision.experience, "control");
  assert.equal(treatment.record.decision.experience, "treatment");
  assert.equal(excluded.record.decision.enrollment, null);
  assert.equal(control.receipt.inserted, 1);
  assert.equal(treatment.receipt.inserted, 1);
  assert.equal(excluded.receipt, null);
  let facts = await rows("poc-partial");
  assert.equal(facts.length, 2);
  const conversion = await post("conversion", { operationId: "conversion-op", experienceOperationId: "treatment-op" });
  assert.equal(conversion.receipt.inserted, 1);
  facts = await rows("poc-partial");
  assert.equal(facts.length, 3);
  const treatmentFact = facts.find((row) => row[2] === treatment.record.eventId);
  const outcomeFact = facts.find((row) => row[2] === conversion.record.eventId);
  assert.equal(treatmentFact[3], "exposure");
  assert.equal(treatmentFact[6], "treatment");
  assert.equal(outcomeFact[3], "outcome");
  assert.deepEqual(treatmentFact.slice(4, 6), outcomeFact.slice(4, 6));
  assert.equal(treatmentFact[4], treatment.record.decision.enrollment.subjectKey);
  assert.equal(treatmentFact[5], treatment.record.decision.enrollment.policyRevision);
  assert.equal(conversion.record.runId, treatment.record.decision.enrollment.runId);
  console.log("PASS enrolled exposure, excluded baseline, and separate conversion");
  const cutoff = Math.max(control.record.occurredAtMs, treatment.record.occurredAtMs) + 86400000;
  const pinned = await report(cutoff, 3);
  assert.deepEqual(pinned.aggregate, { schemaVersion: 1, control: { assigned: 1, mature: 1, converted: 0 }, treatment: { assigned: 1, mature: 1, converted: 1 }, crossoverSubjects: 0 });
  await stop();
  await start();
  const replayExperience = await post("experience", { operationId: "treatment-op", userId: users.treatment, coveragePct: 40 });
  const replayConversion = await post("conversion", { operationId: "conversion-op", experienceOperationId: "treatment-op" });
  assert.deepEqual(replayExperience.record, treatment.record);
  assert.deepEqual(replayConversion.record, conversion.record);
  assert.equal(replayExperience.receipt.duplicates, 1);
  assert.deepEqual(replayExperience.receipt.receipts, treatment.receipt.receipts);
  assert.equal(replayConversion.receipt.duplicates, 1);
  assert.deepEqual(replayConversion.receipt.receipts, conversion.receipt.receipts);
  assert.deepEqual(await rows("poc-partial"), facts);
  assert.deepEqual(await report(cutoff, 3), pinned);
  await post("experience", { operationId: "treatment-op", userId: "different", coveragePct: 40 }, 409);
  console.log("PASS durable operation replay and fixed-watermark report");
  const full = await post("assignment", { userId: "conflict-user", coveragePct: 100 });
  assert(full.enrollment);
  const eventId = JSON.stringify(["conflict-op", "poc-full", "exposure"]);
  await capture("poc-full", [{ schemaVersion: 1, eventId, occurredAtMs: Date.now() - 1000, kind: "exposure", subjectKey: "different-subject", policyRevision: 1, arm: "control" }]);
  await post("experience", { operationId: "conflict-op", userId: "conflict-user", coveragePct: 100 }, 503);
  console.log("PASS capture failure blocks experience");
  // A rejected capture must not poison a separate admitted operation.
  const recovered = await post("experience", { operationId: "recovered-op", userId: "conflict-user", coveragePct: 100 });
  assert.equal(recovered.receipt.inserted, 1);
  const duplicate = await post("experience", { operationId: "recovered-op", userId: "conflict-user", coveragePct: 100 });
  assert.equal(duplicate.receipt.duplicates, 1);
  assert.deepEqual(duplicate.receipt.receipts, recovered.receipt.receipts);
  assert.equal((await rows("poc-full")).length, 2);
  assert.deepEqual(await report(cutoff, 3), pinned);
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await rm(state, { recursive: true, force: true });
}
