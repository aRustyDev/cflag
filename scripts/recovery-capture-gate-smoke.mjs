import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { compareCaptureEvidence } from "../packages/recovery-admission/reconcile.ts";

const root = await mkdtemp(join(tmpdir(), "cflag-recovery-capture-"));
const origin = "http://127.0.0.1:18813";
const env = { ...process.env, CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_ENVIRONMENT: "local", CFLAG_PROJECT: "cflag", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "1", CFLAG_RECOVERY_TEST_GATE: "1", CFLAG_PRODUCERS: JSON.stringify(["cflag-fixture", "fixture-second"]) };
for (const key of Object.keys(env)) if ((key.startsWith("CLOUDFLARE_") && key !== "CLOUDFLARE_DEV_REGISTRY_PATH") || key.startsWith("CF_API_")) delete env[key];
let server, output = "";
async function start() {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18813"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", data => output += data);
  server.stderr.on("data", data => output += data);
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await post("recovery-admission", { action: "status" })).ok) return; } catch {}
    await delay(500);
  }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise(resolve => server.once("exit", resolve));
  process.kill(-server.pid, "SIGTERM");
  await done;
  server = undefined;
}
async function post(path, body) {
  return fetch(`${origin}/__poc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function gate(action, args = {}) {
  const response = await post("recovery-admission", { action, ...args });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
const eventTime = Date.now();
const event = id => ({ schemaVersion: 1, eventId: id, occurredAtMs: eventTime, kind: "exposure", subjectKey: "synthetic-subject", policyRevision: 1, arm: "control" });
async function capture(id, fault, second = false) {
  return post(second ? "capture-second" : "capture", { runId: "poc-full", events: [event(id)], fault });
}
async function factQuery(sql) {
  const response = await fetch(`${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-api-ExperimentFacts/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "facts/cflag/local/poc-full", queries: [{ sql }] }) });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result[0].rows;
}
async function rows() { return factQuery("SELECT seq, event_id FROM facts ORDER BY seq"); }
async function initializeFacts() { return (await post("recovery-facts-initialize", { runId: "poc-full" })).json(); }
try {
  await start();
  assert.deepEqual(await gate("status"), { state: "held", generation: 0, active: 0 });
  assert.equal((await capture("blocked-initially")).status, 503);
  assert.equal(await initializeFacts(), false);
  assert.deepEqual(await factQuery("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name IN ('facts','run_contract','facts_attribution')"), []);
  await stop(); await start();
  assert.equal(await initializeFacts(), false);
  assert.deepEqual(await factQuery("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name IN ('facts','run_contract','facts_attribution')"), []);
  assert.equal(await gate("open", { generation: 0 }), true);
  assert.equal(await (await post("recovery-catalog-initialize", {})).json(), true);
  assert.equal(await initializeFacts(), true);
  assert.equal(await initializeFacts(), true);
  const invalidContext = await post("recovery-admission", { action: "begin", context: { type: "capture", runId: "poc-full", producerId: "cflag-fixture", subjectKey: "must-not-be-stored" } });
  assert.equal(invalidContext.status, 500);
  assert.equal((await gate("status")).active, 0);
  const fake = await gate("begin", { context: { type: "capture", runId: "poc-full", producerId: "cflag-fixture", events: [{ eventRef: "a".repeat(64), factDigest: "b".repeat(64) }] } });
  assert.equal(await gate("complete-capture", { id: fake.id, sequences: [0] }), false);
  assert.equal(await gate("complete-capture", { id: fake.id, sequences: [1, 2] }), false);
  assert.equal((await gate("status")).active, 1);
  assert.deepEqual((await gate("capture-evidence")).records, []);
  assert.equal(await gate("finish", { id: fake.id }), true);
  // Older barrier records have no detail row; keep them visible and blocking.
  const legacy = await gate("begin");
  const legacyQuery = await fetch(`${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-recovery-test-RecoveryAdmission/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "recovery/cflag/local", queries: [{ sql: `DELETE FROM recovery_operation_details WHERE id = '${legacy.id}'` }, { sql: `UPDATE recovery_operations SET kind = 'control' WHERE id = '${legacy.id}'` }] }) });
  assert.equal(legacyQuery.status, 200, await legacyQuery.clone().text());
  const oldRecord = (await gate("outstanding")).operations[0];
  assert.deepEqual(oldRecord, { id: legacy.id, kind: "control", generation: null, startedAtMs: null, context: null });
  assert.equal(await gate("finish", { id: legacy.id }), false, "a control lease without details may be an uncertain retirement");
  const restoreKind = await fetch(`${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-recovery-test-RecoveryAdmission/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "recovery/cflag/local", queries: [{ sql: `UPDATE recovery_operations SET kind = 'capture' WHERE id = '${legacy.id}'` }] }) });
  assert.equal(restoreKind.status, 200, await restoreKind.clone().text());
  assert.equal(await gate("finish", { id: legacy.id }), true);
  const leases = [];
  for (let i = 0; i < 3; i++) leases.push(await gate("begin", { context: { type: "capture", runId: "poc-full", producerId: "cflag-fixture" } }));
  const paged = [];
  let after = "";
  do {
    const page = await gate("outstanding", { after, limit: 1 });
    paged.push(...page.operations);
    after = page.next;
  } while (after !== null);
  assert.deepEqual(paged.map(record => record.id).sort(), leases.map(lease => lease.id).sort());
  for (const record of paged) assert.deepEqual(record.context, { type: "capture", runId: "poc-full", producerId: "cflag-fixture" });
  for (const lease of leases) assert.equal(await gate("finish", { id: lease.id }), true);
  const detailQuery = await fetch(`${origin}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/cflag-recovery-test-RecoveryAdmission/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: "recovery/cflag/local", queries: [{ sql: "SELECT COUNT(*) FROM recovery_operation_details" }] }) });
  assert.equal(detailQuery.status, 200);
  assert.deepEqual((await detailQuery.json()).result[0].rows, [[0]]);
  const first = await (await capture("first")).json();
  assert.equal(first.inserted, 1);
  assert.deepEqual(await rows(), [[1, "first"]]);
  const firstEvidence = await gate("capture-evidence");
  assert.equal(firstEvidence.records.length, 1);
  assert.deepEqual(firstEvidence.records[0].sequences, [1]);
  assert.equal(firstEvidence.records[0].context.events[0].eventRef, createHash("sha256").update(JSON.stringify(["cflag-fixture", "first"])).digest("hex"));
  assert.equal(firstEvidence.records[0].context.events[0].factDigest, (await factQuery("SELECT digest FROM facts WHERE event_id = 'first'"))[0][0]);
  assert.equal(JSON.stringify(firstEvidence).includes("synthetic-subject"), false);

  // A transaction interruption is observed as an unknown RPC outcome by the
  // wrapper, even though this test can independently inspect its rollback.
  assert.equal((await capture("uncertain", "before_commit")).status, 503);
  assert.deepEqual(await rows(), [[1, "first"]]);
  const pending = await gate("outstanding");
  assert.equal(pending.operations.length, 2);
  const parent = pending.operations.find(operation => operation.context?.type === "capture");
  const child = pending.operations.find(operation => operation.context?.type === "facts-append");
  assert(parent && child, "both the Capture caller and direct facts call remain uncertain");
  for (const operation of [parent, child]) {
    assert.equal(operation.kind, "capture"); assert.equal(operation.generation, 0);
    assert(Number.isSafeInteger(operation.startedAtMs));
    assert.equal(operation.context.runId, "poc-full");
    assert.equal(operation.context.producerId, "cflag-fixture");
    assert.equal(operation.context.events.length, 1);
  }
  assert.deepEqual(child.context.events, parent.context.events);
  await factQuery("DROP INDEX facts_attribution");
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 1, active: 2 });
  assert.equal((await capture("blocked-draining")).status, 503);
  assert.equal(await gate("open", { generation: 1 }), false);
  await stop();
  await start();
  assert.deepEqual(await gate("status"), { state: "draining", generation: 1, active: 2 });
  assert.deepEqual(await gate("outstanding"), pending);
  assert.deepEqual(await gate("capture-evidence"), firstEvidence);
  assert.deepEqual(await rows(), [[1, "first"]]);
  assert.equal(await initializeFacts(), false);
  assert.deepEqual(await factQuery("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'facts_attribution'"), []);
  // This release is test-only: the rollback was inspected above. A production
  // operator must reconcile the effect before resolving an outstanding lease.
  for (const operation of pending.operations) assert.equal(await gate("finish", { id: operation.id }), true);
  assert.deepEqual(await gate("status"), { state: "held", generation: 1, active: 0 });
  assert.equal((await capture("blocked-held")).status, 503);
  assert.equal(await gate("open", { generation: 0 }), false);
  assert.equal(await gate("open", { generation: 1 }), true);
  assert.equal(await initializeFacts(), true);
  assert.deepEqual(await factQuery("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'facts_attribution'"), [["facts_attribution"]]);
  assert.equal((await (await capture("second", undefined, true)).json()).inserted, 1);
  assert.deepEqual(await rows(), [[1, "first"], [2, "second"]]);
  assert.deepEqual(await gate("hold"), { state: "held", generation: 2, active: 0 });
  const blockedSecond = await capture("blocked-second", undefined, true);
  assert(blockedSecond.status >= 500);
  assert.deepEqual(await rows(), [[1, "first"], [2, "second"]]);
  assert.equal(await gate("open", { generation: 2 }), true);
  assert.equal((await capture("committed-before-evidence", "before-evidence")).status, 503);
  assert.deepEqual(await rows(), [[1, "first"], [2, "second"], [3, "committed-before-evidence"]]);
  const uncertainJournal = await gate("capture-evidence");
  assert.equal(uncertainJournal.records.length, 2);
  const uncertainLease = (await gate("outstanding")).operations[0];
  assert.equal(uncertainLease.context.events[0].eventRef, createHash("sha256").update(JSON.stringify(["cflag-fixture", "committed-before-evidence"])).digest("hex"));
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 3, active: 1 });
  await stop(); await start();
  assert.deepEqual(await gate("capture-evidence"), uncertainJournal);
  assert.deepEqual((await gate("outstanding")).operations[0], uncertainLease);
  assert.equal((await factQuery("SELECT seq FROM facts WHERE event_id = 'committed-before-evidence'"))[0][0], 3);
  // Synthetic inspection established the committed fact; real recovery must
  // also establish that no work remains in flight before resolving the lease.
  assert.equal(await gate("finish", { id: uncertainLease.id }), true);
  assert.equal(await gate("open", { generation: 3 }), true);
  const retry = await (await capture("committed-before-evidence")).json();
  assert.equal(retry.duplicates, 1); assert.equal(retry.receipts[0].sequence, 3);
  assert.equal((await gate("capture-evidence")).records.length, 3);
  assert.equal((await capture("lost-after-evidence", "after-evidence")).status, 503);
  assert.equal((await gate("status")).active, 0);
  assert.equal((await gate("capture-evidence")).records.length, 4);
  const lostRetry = await (await capture("lost-after-evidence")).json();
  assert.equal(lostRetry.duplicates, 1); assert.equal(lostRetry.receipts[0].sequence, 4);
  const batchResponse = await post("capture", { runId: "poc-full", events: [event("batch-a"), event("first"), event("batch-b")] });
  assert.equal(batchResponse.status, 200, await batchResponse.clone().text());
  const batch = await batchResponse.json();
  assert.equal(batch.inserted, 2); assert.equal(batch.duplicates, 1);
  assert.deepEqual(batch.receipts.map(receipt => receipt.sequence), [5, 1, 6]);
  const evidence = [];
  let cursor = 0;
  do {
    const page = await gate("capture-evidence", { afterEvidence: cursor, limit: 1 });
    evidence.push(...page.records); cursor = page.next;
  } while (cursor !== null);
  assert.equal(evidence.length, 6);
  assert.deepEqual(evidence.slice(0, 5).map(record => record.sequences[0]), [1, 2, 3, 4, 4]);
  assert.deepEqual(evidence[5].sequences, [5, 1, 6]);
  assert.deepEqual(evidence[5].context.events.map(item => item.eventRef), ["batch-a", "first", "batch-b"].map(id => createHash("sha256").update(JSON.stringify(["cflag-fixture", id])).digest("hex")));
  async function observedFor(producerId) {
    const data = await factQuery("SELECT producer_id, event_id, digest, seq FROM facts ORDER BY seq");
    return data.filter(row => row[0] === producerId).map(row => ({ eventRef: createHash("sha256").update(JSON.stringify([row[0], row[1]])).digest("hex"), factDigest: row[2], sequence: row[3] }));
  }
  for (const record of evidence) assert.equal(compareCaptureEvidence(record, record.context, await observedFor(record.context.producerId), true).matched, true);
  assert.deepEqual(await gate("hold"), { state: "held", generation: 4, active: 0 });
  // Synthetic test-only loss simulates one fact missing after a restore. It is
  // not a PITR operation or proof that production recovery is isolated.
  await factQuery("DELETE FROM facts WHERE seq = 4");
  const unmatched = [];
  for (const record of evidence) {
    const result = compareCaptureEvidence(record, record.context, await observedFor(record.context.producerId), true);
    if (!result.matched) unmatched.push({ cursor: record.cursor, issues: result.issues });
  }
  assert.deepEqual(unmatched, evidence.slice(3, 5).map(record => ({ cursor: record.cursor, issues: [{ index: 0, reason: "missing" }] })));
  assert.deepEqual(await gate("capture-evidence"), { records: evidence, next: null });
  assert.deepEqual(await gate("status"), { state: "held", generation: 4, active: 0 });
  console.log("PASS local capture admission and receipt evidence survive uncertain commits and retries");
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
