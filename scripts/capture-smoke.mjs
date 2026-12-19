import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const state = await mkdtemp(join(tmpdir(), "cflag-capture-"));
const origin = "http://127.0.0.1:18790";
const explorer = `${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces`;
const env = { ...process.env, CFLAG_STATE_DIR: state, CFLAG_TEST_FAULTS: "1" };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server;
let output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18790"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
async function capture(runId, events, expectedStatus = 200, fault) {
  const response = await fetch(`${origin}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId, events, fault }) });
  assert.equal(response.status, expectedStatus, await response.clone().text());
  return expectedStatus === 503 ? null : response.json();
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
const eventTime = Date.now();
const exposure = { schemaVersion: 1, eventId: "exposure-1", occurredAtMs: eventTime, kind: "exposure", subjectKey: "synthetic-subject", policyRevision: 1, arm: "control" };
const outcome = { schemaVersion: 1, eventId: "outcome-1", occurredAtMs: eventTime + 1, kind: "outcome", subjectKey: "synthetic-subject", policyRevision: 1, conversionEvent: "converted" };
try {
  await start();
  await capture("poc-full", [exposure], 503, "before_commit");
  assert.deepEqual(await rows("poc-full"), []);
  await capture("poc-full", [exposure], 503, "lost_reply");
  const firstRetry = await capture("poc-full", [exposure]);
  const secondRetry = await capture("poc-full", [exposure]);
  assert.deepEqual(firstRetry, secondRetry);
  assert.equal((await rows("poc-full")).length, 1);
  assert.deepEqual(firstRetry, { ok: true, inserted: 0, duplicates: 1, receipts: [{ producerId: "cflag-fixture", eventId: "exposure-1", sequence: 1 }] });
  const aggregate = async () => (await fetch(`${origin}/__poc/aggregate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: "poc-full", asOfMs: eventTime + 86400000, maxSequence: 1 }) })).json();
  const pinned = await aggregate();
  await capture("poc-full", [exposure]);
  assert.deepEqual(await aggregate(), pinned);
  console.log("PASS interruption rollback, lost reply, stable receipt and fixed aggregate");
  const appended = await capture("poc-full", [exposure, outcome]);
  assert.equal(appended.inserted, 1);
  assert.equal(appended.duplicates, 1);
  const initial = await rows("poc-full");
  assert.deepEqual(initial, [[1, "cflag-fixture", "exposure-1", "exposure", "synthetic-subject", 1, "control", null], [2, "cflag-fixture", "outcome-1", "outcome", "synthetic-subject", 1, null, "converted"]]);
  console.log("PASS exposure and outcome persist with acknowledged counts");
  await stop();
  await start();
  assert.deepEqual(await rows("poc-full"), initial);
  console.log("PASS committed rows survive restart");
  assert.deepEqual(await capture("poc-full", [exposure]), firstRetry);
  assert.deepEqual(await rows("poc-full"), initial);
  await capture("poc-full", [{ ...exposure, eventId: "new-event" }, { ...exposure, arm: "treatment" }], 409);
  assert.deepEqual(await rows("poc-full"), initial);
  console.log("PASS duplicate replay and atomic conflict rollback");
  assert.deepEqual(await capture("poc-partial", [exposure]), { ok: true, inserted: 1, duplicates: 0, receipts: firstRetry.receipts });
  assert.deepEqual(await rows("poc-partial"), [initial[0]]);
  assert.deepEqual(await rows("poc-full"), initial);
  const before = await objects();
  await capture("unknown", [exposure], 404);
  assert.deepEqual(await objects(), before);
  console.log("PASS run isolation and unknown-run rejection");
  await delay(100);
  const observations = output.split("\n").filter((line) => line.includes('"event":"capture_completed"')).map((line) => JSON.parse(line.slice(line.indexOf('{'))));
  assert.ok(observations.some((entry) => entry.outcome === "accepted" && entry.inserted === 1));
  assert.ok(observations.some((entry) => entry.outcome === "accepted" && entry.duplicates === 1));
  assert.ok(observations.some((entry) => entry.outcome === "conflict"));
  assert.ok(observations.some((entry) => entry.outcome === "unknown_run"));
  assert.ok(observations.some((entry) => entry.outcome === "error"));
  const observedText = JSON.stringify(observations);
  for (const sentinel of ["synthetic-subject", "exposure-1", "poc-full", "cflag-fixture"]) assert.ok(!observedText.includes(sentinel));
  console.log("PASS capture telemetry outcomes, retry counts and identifier redaction");
  const factsEvents = output.split("\n").filter((line) => line.includes('"event":"facts_append"')).map((line) => JSON.parse(line.slice(line.indexOf('{'))));
  assert.ok(factsEvents.some((entry) => entry.outcome === "committed" && entry.inserted === 1));
  assert.ok(factsEvents.some((entry) => entry.outcome === "committed" && entry.duplicates === 1));
  assert.ok(factsEvents.some((entry) => entry.outcome === "conflict"));
  assert.ok(factsEvents.some((entry) => entry.outcome === "error"));
  for (const sentinel of ["synthetic-subject", "exposure-1", "poc-full", "cflag-fixture"]) assert.ok(!JSON.stringify(factsEvents).includes(sentinel));
  console.log("PASS facts commit, rollback, replay and identifier redaction");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await rm(state, { recursive: true, force: true });
}
