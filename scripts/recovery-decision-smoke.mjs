import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { compareCaptureEvidence } from "../packages/recovery-admission/reconcile.ts";

const root = await mkdtemp(join(tmpdir(), "cflag-recovery-decision-"));
const base = "http://127.0.0.1:18817";
const env = { ...process.env, CFLAG_STATE_DIR: join(root, "state"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "1", CFLAG_RECOVERY_TEST_GATE: "1" };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server, output = "", launch = 0;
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
async function post(path, body) { return fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
async function gate(action, args = {}) {
  const response = await post("/__poc/recovery-admission", { action, ...args });
  assert.equal(response.status, 200, await response.clone().text()); return response.json();
}
async function query(namespace, object, sql) {
  const response = await post(`/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/${namespace}/query`, { durable_object_name: object, queries: [{ sql }] });
  assert.equal(response.status, 200, await response.clone().text()); return (await response.json()).result[0].rows;
}
const recoveryQuery = sql => query("cflag-recovery-test-RecoveryAdmission", "recovery/cflag/local", sql);
const factsQuery = sql => query("cflag-api-ExperimentFacts", "facts/cflag/local/poc-full", sql);
const actor = "synthetic-operator", reviewer = "synthetic-reviewer";
const eventTime = Date.now();
const event = eventId => ({ schemaVersion: 1, eventId, occurredAtMs: eventTime, kind: "exposure", subjectKey: "synthetic-subject", policyRevision: 1, arm: "control" });
async function capture(id) {
  const response = await post("/__poc/capture", { runId: "poc-full", events: [event(id)] });
  assert.equal(response.status, 200, await response.clone().text()); return response.json();
}
async function observations() {
  return (await factsQuery("SELECT producer_id, event_id, digest, seq FROM facts ORDER BY seq")).map(row => ({ eventRef: createHash("sha256").update(JSON.stringify([row[0], row[1]])).digest("hex"), factDigest: row[2], sequence: row[3] }));
}
try {
  await start();
  assert.equal(await gate("open", { generation: 0 }), true);
  assert.equal(await (await post("/__poc/recovery-catalog-initialize", {})).json(), true);
  assert.equal(await (await post("/__poc/recovery-facts-initialize", { runId: "poc-full" })).json(), true);
  assert.equal((await capture("before-checkpoint")).receipts[0].sequence, 1);
  assert.deepEqual(await gate("hold"), { state: "held", generation: 1, active: 0 });
  const inventory = ["catalog", "main"];
  assert.equal(await gate("test-checkpoint-start", { generation: 1, actor }), null);
  assert.equal(await gate("test-checkpoint-start", { generation: 1, actor, inventory: [] }), null);
  assert.equal(await gate("test-checkpoint-start", { generation: 1, actor, inventory: ["catalog", "catalog"] }), null);
  const abandoned = await gate("test-checkpoint-start", { generation: 1, actor, inventory });
  assert(abandoned?.id);
  assert.equal(await gate("open", { generation: 1 }), false);
  await recoveryQuery(`UPDATE recovery_test_checkpoint_build SET captured_at_ms = ${Date.now() - 3_600_001} WHERE id = '${abandoned.id}'`);
  assert.equal(await gate("test-checkpoint-seal", { generation: 1, id: abandoned.id, manifest: [{ name: "catalog", bookmark: "synthetic-catalog" }], actor }), false);
  assert.equal(await gate("test-checkpoint-cancel", { generation: 2, id: abandoned.id, actor }), false);
  assert.equal(await gate("test-checkpoint-cancel", { generation: 1, id: abandoned.id, actor }), true);
  const checkpoint = await gate("test-checkpoint-start", { generation: 1, actor, inventory });
  assert.equal(checkpoint.evidenceCursor, 1);
  assert.equal(await gate("test-checkpoint-start", { generation: 1, actor, inventory }), null);
  assert.equal(await gate("open", { generation: 1 }), false);
  await stop(); await start();
  assert.equal(await gate("open", { generation: 1 }), false, "checkpoint collection must survive restart");
  const manifest = [{ name: "catalog", bookmark: "synthetic-catalog-bookmark" }, { name: "main", bookmark: "synthetic-facts-bookmark" }];
  assert.equal(await gate("test-checkpoint-seal", { generation: 1, id: checkpoint.id, manifest: [], actor }), false);
  assert.equal(await gate("test-checkpoint-seal", { generation: 1, id: checkpoint.id, manifest: [manifest[0], manifest[0]], actor }), false);
  assert.equal(await gate("test-checkpoint-seal", { generation: 1, id: checkpoint.id, manifest: [manifest[0]], actor }), false, "missing inventory object must not seal");
  assert.equal(await gate("test-checkpoint-seal", { generation: 1, id: checkpoint.id, manifest: [manifest[0], { name: "wrong", bookmark: "synthetic" }], actor }), false, "same-sized wrong object set must not seal");
  assert.equal(await gate("test-checkpoint-seal", { generation: 1, id: checkpoint.id, manifest: [...manifest, { name: "unexpected", bookmark: "synthetic" }], actor }), false, "unknown inventory object must not seal");
  assert.equal(await gate("test-checkpoint-seal", { generation: 2, id: checkpoint.id, manifest, actor }), false);
  assert.equal(await gate("test-checkpoint-seal", { generation: 1, id: checkpoint.id, manifest, actor }), true);
  assert.equal(await gate("open", { generation: 1 }), true);
  assert.equal((await capture("after-checkpoint-lost")).receipts[0].sequence, 2);
  assert.equal((await capture("after-checkpoint-kept")).receipts[0].sequence, 3);
  const drainingLease = await gate("begin");
  assert(drainingLease?.id);
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 2, active: 1 });
  const holdStart = (await recoveryQuery("SELECT started_at_ms FROM recovery_hold_start WHERE id = 1 AND generation = 2"))[0][0];
  await stop(); await start();
  assert.equal((await recoveryQuery("SELECT started_at_ms FROM recovery_hold_start WHERE id = 1 AND generation = 2"))[0][0], holdStart);
  assert.equal(await gate("finish", { id: drainingLease.id }), true);
  assert.deepEqual(await gate("status"), { state: "held", generation: 2, active: 0 });
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${holdStart - 3_600_001} WHERE id = '${checkpoint.id}'`);
  assert.equal(await gate("test-begin-recovery", { generation: 2, checkpointId: checkpoint.id, actor }), null, "stale checkpoint must not start a restore");
  const expiredHold = Date.now() - 3_600_001;
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${expiredHold - 1} WHERE id = '${checkpoint.id}'`);
  await recoveryQuery(`UPDATE recovery_hold_start SET started_at_ms = ${expiredHold} WHERE id = 1`);
  assert.equal(await gate("test-begin-recovery", { generation: 2, checkpointId: checkpoint.id, actor }), null, "a hold that already exceeded the RTO must not start a restore");
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${checkpoint.capturedAtMs} WHERE id = '${checkpoint.id}'`);
  await recoveryQuery(`UPDATE recovery_hold_start SET started_at_ms = ${holdStart} WHERE id = 1`);
  await recoveryQuery(`UPDATE recovery_test_checkpoint_inventory SET names = '["catalog"]' WHERE checkpoint_id = '${checkpoint.id}'`);
  assert.equal(await gate("test-begin-recovery", { generation: 2, checkpointId: checkpoint.id, actor }), null, "mismatched inventory must not begin recovery");
  await recoveryQuery(`UPDATE recovery_test_checkpoint_inventory SET names = '["catalog","main"]' WHERE checkpoint_id = '${checkpoint.id}'`);
  const recovery = await gate("test-begin-recovery", { generation: 2, checkpointId: checkpoint.id, actor });
  assert.equal(recovery.endCursor, 3);
  assert.equal((await recoveryQuery(`SELECT started_at_ms FROM recovery_test_cases WHERE id = '${recovery.id}'`))[0][0], holdStart, "RTO must include the hold and drain interval");
  assert.deepEqual(await gate("test-recovery-manifest", { generation: 2, caseId: recovery.id }), manifest);
  assert.equal(await gate("test-recovery-manifest", { generation: 1, caseId: recovery.id }), null);
  await recoveryQuery("UPDATE recovery_capture_evidence SET sequences = '[99]' WHERE cursor = 2");
  assert.equal(await gate("test-recovery-manifest", { generation: 2, caseId: recovery.id }), null, "changed receipt evidence must block restore selection");
  await recoveryQuery("UPDATE recovery_capture_evidence SET sequences = '[2]' WHERE cursor = 2");
  assert.deepEqual(await gate("test-recovery-manifest", { generation: 2, caseId: recovery.id }), manifest);
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${checkpoint.capturedAtMs - 1} WHERE id = '${checkpoint.id}'`);
  assert.equal(await gate("test-recovery-manifest", { generation: 2, caseId: recovery.id }), null, "changed checkpoint metadata must not drive a restore");
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${checkpoint.capturedAtMs} WHERE id = '${checkpoint.id}'`);
  assert.equal(await gate("test-checkpoint-start", { generation: 2, actor, inventory }), null);
  assert.equal(await gate("open", { generation: 2 }), false);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  const evidence = (await gate("capture-evidence")).records;
  assert.equal(evidence.length, 3);
  assert.equal(await gate("test-record-evidence", { caseId: recovery.id, generation: 2, cursor: 1, verdict: "missing", actor }), true);
  assert.equal(await gate("test-accept-loss", { caseId: recovery.id, generation: 2, cursor: 1, actor: reviewer }), false);
  assert.equal(await gate("test-record-evidence", { caseId: recovery.id, generation: 2, cursor: 2, verdict: "conflict", actor }), true);
  assert.equal(await gate("test-accept-loss", { caseId: recovery.id, generation: 2, cursor: 2, actor: reviewer }), false);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  // Local-only deletion simulates a post-checkpoint missing fact. It is not PITR.
  await factsQuery("DELETE FROM facts WHERE seq = 2");
  const observed = await observations();
  for (const item of evidence) {
    const comparison = compareCaptureEvidence(item, item.context, observed, true);
    const verdict = comparison.matched ? "matched" : comparison.issues.every(issue => issue.reason === "missing") ? "missing" : "conflict";
    assert.equal(await gate("test-record-evidence", { caseId: recovery.id, generation: 2, cursor: item.cursor, verdict, actor }), true);
  }
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  assert.equal(await gate("open", { generation: 2 }), false);
  assert.equal(await gate("test-accept-loss", { caseId: recovery.id, generation: 2, cursor: 2, actor: reviewer }), true);
  await stop(); await start();
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).state, "reconciling");
  assert.equal(await gate("open", { generation: 2 }), false);
  const restoreArgs = { caseId: recovery.id, generation: 2, actor };
  assert.equal(await gate("test-claim-restore", { ...restoreArgs, name: "unknown" }), null);
  assert.equal(await gate("test-verify-restore", { ...restoreArgs, name: "catalog" }), false);
  const catalogRestore = await gate("test-claim-restore", { ...restoreArgs, name: "catalog" });
  assert.equal(catalogRestore.bookmark, manifest.find(entry => entry.name === "catalog").bookmark);
  assert.equal(await gate("test-claim-restore", { ...restoreArgs, name: "catalog" }), null);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  await stop(); await start();
  assert.equal(await gate("test-claim-restore", { ...restoreArgs, name: "catalog" }), null, "started restore remains claimed after restart");
  assert.equal(await gate("test-schedule-restore", { ...restoreArgs, name: "catalog", token: "bad" }), false);
  assert.equal(await gate("test-schedule-restore", { ...restoreArgs, name: "catalog", token: catalogRestore.token }), false, "missing undo cannot mark scheduled");
  assert.equal(await gate("test-schedule-restore", { ...restoreArgs, name: "catalog", token: catalogRestore.token, undo: "x".repeat(513) }), false, "oversized undo cannot mark scheduled");
  assert.equal(await gate("test-restore-undo", { ...restoreArgs, name: "catalog" }), null);
  // Force a constraint failure after the state update inside the same transaction.
  // The synthetic conflict is removed only to let this disposable test continue.
  await recoveryQuery(`INSERT INTO recovery_test_restore_undo(case_id, name, bookmark) VALUES ('${recovery.id}', 'catalog', 'injected-conflict')`);
  const failedSchedule = await post("/__poc/recovery-admission", { action: "test-schedule-restore", ...restoreArgs, name: "catalog", token: catalogRestore.token, undo: "synthetic-catalog-undo" });
  assert.equal(failedSchedule.ok, false, "a conflicting undo record must fail scheduling");
  assert.equal((await recoveryQuery(`SELECT state FROM recovery_test_restores WHERE case_id = '${recovery.id}' AND name = 'catalog'`))[0][0], "started", "failed evidence insert must roll back the scheduled state");
  assert.equal(await gate("test-restore-undo", { ...restoreArgs, name: "catalog" }), null);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  assert.equal(await gate("open", { generation: 2 }), false);
  await recoveryQuery(`DELETE FROM recovery_test_restore_undo WHERE case_id = '${recovery.id}' AND name = 'catalog'`);
  assert.equal(await gate("test-schedule-restore", { ...restoreArgs, name: "catalog", token: catalogRestore.token, undo: "synthetic-catalog-undo" }), true);
  assert.equal(await gate("test-restore-undo", { ...restoreArgs, name: "catalog" }), "synthetic-catalog-undo");
  await stop(); await start();
  assert.equal(await gate("test-restore-undo", { ...restoreArgs, name: "catalog" }), "synthetic-catalog-undo", "undo survives barrier restart");
  assert.equal(await gate("test-restore-undo", { ...restoreArgs, generation: 3, name: "catalog" }), null);
  assert.equal(await gate("test-schedule-restore", { ...restoreArgs, name: "catalog", token: catalogRestore.token, undo: "other" }), false);
  assert.equal(await gate("test-verify-restore", { ...restoreArgs, name: "catalog" }), true);
  assert.equal(await gate("test-verify-restore", { ...restoreArgs, name: "catalog" }), false);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false, "missing object restoration blocks approval");
  const mainRestore = await gate("test-claim-restore", { ...restoreArgs, name: "main" });
  assert.equal(mainRestore.bookmark, manifest.find(entry => entry.name === "main").bookmark);
  assert.equal(await gate("test-schedule-restore", { ...restoreArgs, name: "main", token: mainRestore.token, undo: "synthetic-main-undo" }), true);
  assert.equal(await gate("test-verify-restore", { ...restoreArgs, name: "main" }), true);
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, true);
  await recoveryQuery(`DELETE FROM recovery_test_restore_undo WHERE case_id = '${recovery.id}' AND name = 'catalog'`);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false, "missing undo evidence must keep recovery held");
  await recoveryQuery(`INSERT INTO recovery_test_restore_undo(case_id, name, bookmark) VALUES ('${recovery.id}', 'catalog', 'synthetic-catalog-undo')`);
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, true);
  const savedEvidence = (await recoveryQuery("SELECT operation_id, recorded_at_ms, generation, context, sequences FROM recovery_capture_evidence WHERE cursor = 2"))[0];
  await recoveryQuery("DELETE FROM recovery_capture_evidence WHERE cursor = 2");
  assert.equal(await gate("test-recovery-manifest", { generation: 2, caseId: recovery.id }), null, "missing receipt evidence must block restore selection");
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, false);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  const quote = value => "'" + String(value).replaceAll("'", "''") + "'";
  await recoveryQuery(`INSERT INTO recovery_capture_evidence(cursor, operation_id, recorded_at_ms, generation, context, sequences) VALUES (2, ${quote(savedEvidence[0])}, ${savedEvidence[1]}, ${savedEvidence[2]}, ${quote(savedEvidence[3])}, ${quote(savedEvidence[4])})`);
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, true);
  await recoveryQuery(`UPDATE recovery_test_checkpoint_manifests SET manifest = '[]' WHERE checkpoint_id = '${checkpoint.id}'`);
  assert.equal(await gate("test-recovery-manifest", { generation: 2, caseId: recovery.id }), null);
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, false);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  const quoteManifest = JSON.stringify(manifest).replaceAll("'", "''");
  await recoveryQuery(`UPDATE recovery_test_checkpoint_manifests SET manifest = '${quoteManifest}' WHERE checkpoint_id = '${checkpoint.id}'`);
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, true);
  await recoveryQuery(`UPDATE recovery_test_checkpoint_inventory SET names = '["catalog"]' WHERE checkpoint_id = '${checkpoint.id}'`);
  assert.equal(await gate("test-recovery-manifest", { generation: 2, caseId: recovery.id }), null, "changed inventory must block restore selection");
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  await recoveryQuery(`UPDATE recovery_test_checkpoint_inventory SET names = '["catalog","main"]' WHERE checkpoint_id = '${checkpoint.id}'`);
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, true);
  await recoveryQuery("UPDATE recovery_capture_evidence SET sequences = '[99]' WHERE cursor = 2");
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, false);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  await recoveryQuery(`UPDATE recovery_capture_evidence SET sequences = ${quote(savedEvidence[4])} WHERE cursor = 2`);
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, true);
  await recoveryQuery("INSERT INTO recovery_capture_evidence(operation_id, recorded_at_ms, generation, context, sequences) SELECT '00000000-0000-4000-8000-000000000001', recorded_at_ms, generation, context, sequences FROM recovery_capture_evidence WHERE cursor = 3");
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, false);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  await recoveryQuery("DELETE FROM recovery_capture_evidence WHERE operation_id = '00000000-0000-4000-8000-000000000001'");
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).ready, true);
  const times = (await recoveryQuery(`SELECT started_at_ms FROM recovery_test_cases WHERE id = '${recovery.id}'`))[0];
  const startedAt = times[0];
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${startedAt - 3_600_001} WHERE id = '${checkpoint.id}'`);
  await recoveryQuery(`UPDATE recovery_test_case_manifests SET captured_at_ms = ${startedAt - 3_600_001} WHERE case_id = '${recovery.id}'`);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${checkpoint.capturedAtMs} WHERE id = '${checkpoint.id}'`);
  await recoveryQuery(`UPDATE recovery_test_case_manifests SET captured_at_ms = ${checkpoint.capturedAtMs} WHERE case_id = '${recovery.id}'`);
  const expired = Date.now() - 3_600_001;
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${expired - 1} WHERE id = '${checkpoint.id}'`);
  await recoveryQuery(`UPDATE recovery_test_case_manifests SET captured_at_ms = ${expired - 1} WHERE case_id = '${recovery.id}'`);
  await recoveryQuery(`UPDATE recovery_test_cases SET started_at_ms = ${expired} WHERE id = '${recovery.id}'`);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), false);
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${checkpoint.capturedAtMs} WHERE id = '${checkpoint.id}'`);
  await recoveryQuery(`UPDATE recovery_test_case_manifests SET captured_at_ms = ${checkpoint.capturedAtMs} WHERE case_id = '${recovery.id}'`);
  await recoveryQuery(`UPDATE recovery_test_cases SET started_at_ms = ${startedAt} WHERE id = '${recovery.id}'`);
  assert.equal(await gate("test-approve-recovery", { caseId: recovery.id, generation: 2, actor: reviewer }), true);
  assert.equal(await gate("test-record-evidence", { caseId: recovery.id, generation: 2, cursor: 2, verdict: "matched", actor }), false);
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${expired - 1} WHERE id = '${checkpoint.id}'`);
  await recoveryQuery(`UPDATE recovery_test_case_manifests SET captured_at_ms = ${expired - 1} WHERE case_id = '${recovery.id}'`);
  await recoveryQuery(`UPDATE recovery_test_cases SET started_at_ms = ${expired} WHERE id = '${recovery.id}'`);
  assert.equal(await gate("open", { generation: 2 }), false);
  await recoveryQuery(`UPDATE recovery_test_checkpoints SET captured_at_ms = ${checkpoint.capturedAtMs} WHERE id = '${checkpoint.id}'`);
  await recoveryQuery(`UPDATE recovery_test_case_manifests SET captured_at_ms = ${checkpoint.capturedAtMs} WHERE case_id = '${recovery.id}'`);
  await recoveryQuery(`UPDATE recovery_test_cases SET started_at_ms = ${startedAt} WHERE id = '${recovery.id}'`);
  await recoveryQuery(`DELETE FROM recovery_test_checkpoint_inventory WHERE checkpoint_id = '${checkpoint.id}'`);
  assert.equal(await gate("open", { generation: 2 }), false, "missing inventory must block reopening after approval");
  await recoveryQuery(`INSERT INTO recovery_test_checkpoint_inventory(checkpoint_id, names) VALUES ('${checkpoint.id}', '["catalog","main"]')`);
  assert.equal(await gate("open", { generation: 2 }), true);
  assert.equal((await gate("test-recovery-status", { caseId: recovery.id })).state, "completed");
  assert.deepEqual(await recoveryQuery(`SELECT action, actor FROM recovery_test_audit WHERE case_id = '${recovery.id}' AND action IN ('accept-post-checkpoint-loss','approve','reopen') ORDER BY id`), [["accept-post-checkpoint-loss", reviewer], ["approve", reviewer], ["reopen", reviewer]]);
  console.log("PASS local recovery decision holds for unchecked evidence, loss and target breaches until synthetic approval");
} finally { await stop(); await rm(root, { recursive: true, force: true }); }
