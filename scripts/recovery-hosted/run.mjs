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
try {
  const identityResponse = await fetch(new URL("/__rehearsal_identity", url), { redirect: "error", signal: AbortSignal.timeout(10_000) });
  assert(identityResponse.ok);
  assert.equal((await identityResponse.json()).worker, worker, "controller points at a different rehearsal Worker");
  const initial = await post("/read");
  assert.equal(initial.run, null, "refusing to seed an existing rehearsal");
  assert.equal(initial.main.total, 0); assert.equal(initial.adjacent.total, 0);
  const seed = await post("/seed");
  assert.equal(seed.run.environment, "recovery-rehearsal");
  assert.equal(seed.baseline.inserted, 1); assert.equal(seed.adjacent.inserted, 1);
  assert.equal(seed.report.snapshot.factWatermark, 1);
  evidence.observations.seed = seed; await save();
  const before = await post("/read");
  assert.equal(before.authorized, true); assert.equal(before.main.total, 1); assert.equal(before.adjacent.total, 1);
  assert.deepEqual(before.report, seed.report);
  evidence.checkpointStartedAtMs = Date.now();
  const checkpoints = await post("/checkpoint");
  assert(typeof checkpoints.catalog === "string" && checkpoints.catalog.length > 10);
  assert(typeof checkpoints.facts === "string" && checkpoints.facts.length > 10);
  evidence.observations.checkpoints = checkpoints; await save();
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
  for (const [name, bookmark] of [["catalog", checkpoints.catalog], ["main", checkpoints.facts]]) {
    const result = await post("/restore", { name, bookmark });
    assert(typeof result.undo === "string" && result.undo.length > 10);
    evidence.observations[`undo_${name}`] = result.undo; await save();
  }
  // abort() interrupts each request. A 500 is expected, but the restored state
  // below—not the interrupted response—establishes whether the restore worked.
  for (const name of ["catalog", "main"]) {
    const response = await fetch(new URL("/restart", url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }), redirect: "error", signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, 500, `unexpected ${name} restart response`);
  }
  const restored = await post("/read");
  assert.deepEqual(restored.run, seed.run); assert.equal(restored.authorized, true);
  assert.equal(restored.main.total, 1); assert.equal(restored.main.watermark, 1);
  assert.equal(restored.adjacent.total, 1); assert.deepEqual(restored.report, seed.report);
  const replay = await post("/replay");
  assert.equal(replay.receipt.duplicates, 1); assert.deepEqual(replay.receipt.receipts, seed.baseline.receipts);
  evidence.observations.restored = restored; evidence.observations.replay = replay; await save();
  // The actual service remains unavailable for this test: there is no public
  // ingress or scheduler. This exercises reconciliation, not a production hold.
  const reconciled = await post("/reconcile-authority"); assert.equal(reconciled.status, 200);
  const final = await post("/read");
  assert.equal(final.authorized, false); assert.equal(final.main.total, 1); assert.equal(final.adjacent.total, 1);
  assert.deepEqual(final.report, seed.report);
  evidence.observations.final = final;
  evidence.observations.syntheticLossDecision = { receipt: later.receipt.receipts[0], disposition: "outside_checkpoint_accepted_for_test_only" };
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
