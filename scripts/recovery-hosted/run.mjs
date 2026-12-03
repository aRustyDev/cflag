import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";

const worker = process.env.CFLAG_RECOVERY_WORKER_NAME ?? "";
const evidencePath = process.env.CFLAG_RECOVERY_EVIDENCE_PATH ?? "";
const base = process.env.CFLAG_RECOVERY_BASE ?? "";
assert.match(worker, /^cflag-recovery-rehearsal-[a-f0-9]{12}$/);
assert(isAbsolute(evidencePath), "CFLAG_RECOVERY_EVIDENCE_PATH must be an absolute path");
const url = new URL(base);
assert.equal(url.protocol, "http:");
assert.equal(url.hostname, "127.0.0.1");
assert(url.port && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password);
const evidence = { worker, startedAtMs: Date.now(), observations: {} };
await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { mode: 0o600, flag: "wx" });
const save = async () => writeFile(evidencePath, JSON.stringify(evidence, null, 2), { mode: 0o600 });
async function post(path, input = {}) {
  const response = await fetch(new URL(path, url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return response.json();
}
async function expectStatus(path, expected, input = {}) {
  const response = await fetch(new URL(path, url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), redirect: "error", signal: AbortSignal.timeout(30_000) });
  assert.equal(response.status, expected, `${path} returned an unexpected status`);
}
try {
  const identityResponse = await fetch(new URL("/__rehearsal_identity", url), { redirect: "error", signal: AbortSignal.timeout(10_000) });
  assert(identityResponse.ok);
  assert.equal((await identityResponse.json()).worker, worker, "controller points at a different rehearsal Worker");
  const initial = await post("/read");
  assert.equal(initial.run, null, "refusing to seed an existing rehearsal");
  assert.equal(initial.main.total, 0); assert.equal(initial.adjacent.total, 0);
  assert.deepEqual(await post("/gate/status"), { state: "held", generation: 0, active: 0 });
  assert.equal((await post("/gate/open", { generation: 0 })).opened, true);
  const competing = Array.from({ length: 24 }, () => post("/gate/begin"));
  const holding = post("/gate/hold");
  const [admissions, firstHold] = await Promise.all([Promise.all(competing), holding]);
  const accepted = admissions.map(value => value.operation).filter(Boolean);
  assert.equal(new Set(accepted.map(value => value.id)).size, accepted.length);
  assert.equal(firstHold.generation, 1);
  const raced = await post("/gate/status");
  assert.equal(raced.active, accepted.length);
  assert.equal(raced.state, accepted.length ? "draining" : "held");
  assert.equal((await post("/gate/begin")).operation, null);
  for (const operation of accepted) assert.equal((await post("/gate/finish", { id: operation.id })).finished, true);
  assert.deepEqual(await post("/gate/status"), { state: "held", generation: 1, active: 0 });
  evidence.observations.concurrentAdmissions = { attempted: admissions.length, accepted: accepted.length, drained: true }; await save();
  assert.equal((await post("/gate/open", { generation: 1 })).opened, true);
  const seed = await post("/seed");
  assert.equal(seed.run.environment, "recovery-rehearsal");
  assert.equal(seed.baseline.inserted, 1); assert.equal(seed.adjacent.inserted, 1);
  assert.equal(seed.report.snapshot.factWatermark, 1);
  evidence.observations.seed = seed; await save();
  const before = await post("/read");
  assert.equal(before.authorized, true); assert.equal(before.main.total, 1); assert.equal(before.adjacent.total, 1);
  assert.deepEqual(before.report, seed.report);
  const parked = (await post("/gate/begin")).operation;
  assert(parked?.id);
  const draining = await post("/gate/hold");
  assert.deepEqual(draining, { state: "draining", generation: 2, active: 1 });
  await expectStatus("/later", 503);
  await expectStatus("/checkpoint", 409);
  assert.equal((await post("/gate/open", { generation: 2 })).opened, false);
  assert.equal((await post("/gate/begin")).operation, null);
  assert.equal((await post("/gate/finish", { id: "unknown" })).finished, false);
  await expectStatus("/gate/restart", 500);
  assert.deepEqual(await post("/gate/status"), draining, "interrupted in-flight work must remain draining after restart");
  assert.equal((await post("/gate/finish", { id: parked.id })).finished, true);
  assert.equal((await post("/gate/finish", { id: parked.id })).finished, false);
  assert.deepEqual(await post("/gate/status"), { state: "held", generation: 2, active: 0 });
  evidence.observations.draining = draining; await save();
  const marker = await post("/decision/checkpoint-start", { generation: 2 });
  assert.equal(marker.evidenceCursor, 1);
  assert.equal((await post("/gate/open", { generation: 2 })).opened, false, "checkpoint collection must keep the gate held");
  await expectStatus("/gate/restart", 500);
  assert.equal((await post("/gate/open", { generation: 2 })).opened, false, "an interrupted checkpoint must remain held");
  const checkpoints = await post("/checkpoint", { generation: 2, id: marker.id });
  assert.equal(checkpoints.sealed, true);
  assert.deepEqual(checkpoints.names, ["catalog", "main"]);
  assert.match(checkpoints.evidenceDigest, /^[0-9a-f]{64}$/);
  evidence.checkpointStartedAtMs = marker.capturedAtMs;
  evidence.observations.syntheticCheckpointMarker = marker;
  evidence.observations.checkpoints = checkpoints; await save();
  assert.equal((await post("/gate/open", { generation: 2 })).opened, true);
  const later = await post("/later");
  assert.equal(later.receipt.inserted, 1); assert.equal(later.revoked, 200);
  assert.equal(later.receipt.receipts[0].sequence, 2);
  evidence.observations.later = later; await save();
  const changed = await post("/read");
  assert.equal(changed.authorized, false); assert.equal(changed.main.total, 2);
  assert.equal(changed.adjacent.total, 1); assert.deepEqual(changed.report, seed.report);
  evidence.restoreStartedAtMs = Date.now();
  evidence.testCheckpointAgeMs = evidence.restoreStartedAtMs - evidence.checkpointStartedAtMs;
  const started = performance.now();
  const recoveryLease = (await post("/gate/begin")).operation;
  assert(recoveryLease?.id);
  assert.deepEqual(await post("/gate/hold"), { state: "draining", generation: 3, active: 1 });
  await expectStatus("/later", 503);
  await expectStatus("/gate/restart", 500);
  assert.deepEqual(await post("/gate/status"), { state: "draining", generation: 3, active: 1 });
  assert.equal((await post("/gate/finish", { id: recoveryLease.id })).finished, true);
  assert.deepEqual(await post("/gate/status"), { state: "held", generation: 3, active: 0 });
  const recovery = await post("/decision/begin", { generation: 3, checkpointId: marker.id });
  assert.equal(recovery.endCursor, 2);
  const recoveryStatus = await post("/decision/status", { caseId: recovery.id });
  assert(Number.isSafeInteger(recoveryStatus.startedAtMs));
  assert.equal((await post("/gate/open", { generation: 3 })).opened, false);
  evidence.observations.syntheticRecoveryCase = { ...recovery, startedAtMs: recoveryStatus.startedAtMs }; await save();
  await expectStatus("/restore", 400, { name: "main", bookmark: "substitute", generation: 3, caseId: recovery.id });
  await expectStatus("/restore", 409, { name: "main", generation: 3, caseId: recovery.id, testMissingEvidence: true });
  for (const name of ["catalog", "main"]) {
    const result = await post("/restore", { name, generation: 3, caseId: recovery.id });
    assert(typeof result.undo === "string" && result.undo.length > 10);
    evidence.observations[`undo_${name}`] = result.undo; await save();
    await expectStatus("/restore", 409, { name, generation: 3, caseId: recovery.id });
    await expectStatus("/decision/verify-restore", 409, { name, generation: 3, caseId: recovery.id });
  }
  await expectStatus("/gate/restart", 500);
  assert.equal((await post("/gate/open", { generation: 3 })).opened, false);
  assert.equal(await post("/decision/approve", { generation: 3, caseId: recovery.id }), false);
  for (const name of ["catalog", "main"]) {
    assert.equal((await post("/decision/restore-undo", { name, generation: 3, caseId: recovery.id })).undo, evidence.observations[`undo_${name}`], "undo survives barrier restart");
  }
  // abort() interrupts each request. A 500 is expected, but the restored state
  // below—not the interrupted response—establishes whether the restore worked.
  for (const name of ["catalog", "main"]) {
    const response = await fetch(new URL("/restart", url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, generation: 3, caseId: recovery.id }), redirect: "error", signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, 500, `unexpected ${name} restart response`);
  }
  const restored = await post("/read");
  assert.deepEqual(restored.run, seed.run); assert.equal(restored.authorized, true);
  assert.equal(restored.main.total, 1); assert.equal(restored.main.watermark, 1);
  assert.equal(restored.adjacent.total, 1); assert.deepEqual(restored.report, seed.report);
  await expectStatus("/replay", 503);
  evidence.observations.restored = restored; await save();
  for (const name of ["catalog", "main"]) {
    assert.equal((await post("/decision/verify-restore", { name, generation: 3, caseId: recovery.id })).verified, true);
    await expectStatus("/restart", 409, { name, generation: 3, caseId: recovery.id });
  }
  const comparison = await post("/decision/reconcile", { generation: 3, caseId: recovery.id });
  assert.deepEqual(comparison.checks.map(check => [check.cursor, check.verdict]), [[1, "matched"], [2, "missing"]]);
  assert.equal(await post("/decision/accept", { generation: 3, caseId: recovery.id, cursor: 1 }), false);
  assert.equal(await post("/decision/approve", { generation: 3, caseId: recovery.id }), false);
  assert.equal((await post("/gate/open", { generation: 3 })).opened, false);
  evidence.observations.syntheticEvidenceComparison = comparison; await save();
  // The application is not bound to this gate. Review and acceptance here use
  // fixed, unauthenticated synthetic actors and do not authorize real recovery.
  const reconciled = await post("/reconcile-authority"); assert.equal(reconciled.status, 200);
  const final = await post("/read");
  assert.equal(final.authorized, false); assert.equal(final.main.total, 1); assert.equal(final.adjacent.total, 1);
  assert.deepEqual(final.report, seed.report);
  evidence.observations.final = final;
  assert.equal(await post("/decision/accept", { generation: 3, caseId: recovery.id, cursor: 2 }), true);
  assert.equal(await post("/decision/approve", { generation: 3, caseId: recovery.id }), true);
  evidence.observations.syntheticLossDecision = { receipt: later.receipt.receipts[0], cursor: 2, disposition: "outside_checkpoint_accepted_for_test_only" };
  await save();
  assert.equal((await post("/gate/open", { generation: 2 })).opened, false, "a stale hold decision must not reopen the gate");
  assert.equal((await post("/gate/open", { generation: 3 })).opened, true);
  assert.equal((await post("/decision/status", { caseId: recovery.id })).state, "completed");
  const replay = await post("/replay");
  assert.equal(replay.receipt.duplicates, 1); assert.deepEqual(replay.receipt.receipts, seed.baseline.receipts);
  evidence.observations.replay = replay;
  evidence.testReconciliationMs = Math.round(performance.now() - started);
  assert(evidence.testCheckpointAgeMs >= 0 && evidence.testCheckpointAgeMs <= 3_600_000, "test checkpoint exceeds the one-hour target");
  assert(evidence.testReconciliationMs <= 3_600_000, "test reconciliation exceeds the one-hour target");
  evidence.result = "PASS"; await save();
  console.log(JSON.stringify({ result: "PASS", worker, testCheckpointAgeMs: evidence.testCheckpointAgeMs, testReconciliationMs: evidence.testReconciliationMs,
    limitation: "Synthetic isolated objects; no production ingress hold, scheduler hold, Flagship read-back, authorization to reopen, or production RPO/RTO qualification." }));
} catch (error) {
  evidence.result = "FAILED_OR_UNCERTAIN"; evidence.error = String(error); await save();
  throw error;
}
