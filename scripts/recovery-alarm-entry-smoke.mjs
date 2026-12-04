// Actual catalog method with Node shims; this does not emulate Workers input
// gates, alarm delivery, PITR, RPC transport, or production authorization.
import assert from "node:assert/strict";
import { ExperimentCatalog } from "../workers/api/index.ts";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(gate, values = new Map()) {
  const kv = {
    get(key) { return values.get(key); },
    put(key, value) { values.set(key, value); },
    delete(key) { return values.delete(key); },
    list({ prefix, limit }) { return [...values.entries()].filter(([key]) => key.startsWith(prefix)).slice(0, limit); },
  };
  const storage = { kv, async sync() {}, async deleteAlarm() {}, transactionSync(fn) { return fn(); },
    sql: { exec(query) { assert.match(query, /SELECT name FROM report_migrations/); return { toArray: () => [{ name: "already-migrated" }] }; } } };
  const env = { CFLAG_ENVIRONMENT: "local", CFLAG_PROJECT: "fixture", CFLAG_TEST_FAULTS: true, CFLAG_RECOVERY_TEST_GATE: true, RECOVERY_GATE: { getByName: () => gate } };
  return { catalog: new ExperimentCatalog({ storage }, env), values };
}

// A handler that has entered but has not received admission blocks a local
// reconciliation at this check even when the coordinator itself reports held.
{
  const entered = deferred(), decision = deferred();
  let recoveries = 0;
  const gate = { beginCatalogAlarm() { entered.resolve(); return decision.promise; }, async beginCatalogRecovery() { recoveries++; return null; } };
  const f = fixture(gate), alarm = f.catalog.alarm();
  await entered.promise;
  assert.equal(f.values.size, 1);
  assert.equal(await f.catalog.testRecoveryMigration("resume", 1), false);
  assert.equal(recoveries, 0);
  decision.resolve(null); await alarm;
  assert.equal(f.values.size, 0);
  assert.equal(await f.catalog.testRecoveryMigration("resume", 1), false);
  assert.equal(recoveries, 1);
}

// Alarm entry during beginCatalogRecovery causes local reconciliation to
// retain its claim. This is not a guarantee about a later remote completion.
{
  const recoveryStarted = deferred(), recovery = deferred(), alarmStarted = deferred(), alarmDecision = deferred();
  let releases = 0;
  const gate = { beginCatalogRecovery() { recoveryStarted.resolve(); return recovery.promise; }, beginCatalogAlarm() { alarmStarted.resolve(); return alarmDecision.promise; }, async finish() { releases++; return true; } };
  const f = fixture(gate), resume = f.catalog.testRecoveryMigration("resume", 2);
  await recoveryStarted.promise;
  const alarm = f.catalog.alarm(); await alarmStarted.promise;
  recovery.resolve({ id: "recovery-lease", revision: 1 });
  assert.equal(await resume, false); assert.equal(releases, 0);
  alarmDecision.resolve(null); await alarm;
}

// An uncertain admission retains the marker across a synthetic object restart;
// resolution requires independent evidence that the old handler has stopped.
{
  const gate = { async beginCatalogAlarm() { throw new Error("admission unavailable"); }, async beginCatalogRecovery() { throw new Error("must not reconcile"); } };
  const f = fixture(gate);
  await assert.rejects(f.catalog.alarm(), /admission unavailable/);
  assert.equal(f.values.size, 1);
  const restarted = fixture(gate, f.values);
  assert.equal(await restarted.catalog.testRecoveryMigration("resume", 3), false);
}

// Known limitation: an alarm may enter after the last local check while the
// remote completion is pending. The coordinator can still report completion;
// the catalog marker is not an independently enforced reopening fence.
{
  const completing = deferred(), completion = deferred(), entered = deferred(), decision = deferred();
  const gate = { async beginCatalogRecovery() { return { id: "recovery-lease", revision: 1 }; }, completeCatalogRecovery() { completing.resolve(); return completion.promise; }, beginCatalogAlarm() { entered.resolve(); return decision.promise; } };
  const f = fixture(gate), resume = f.catalog.testRecoveryMigration("resume", 4);
  await completing.promise;
  const alarm = f.catalog.alarm(); await entered.promise;
  assert.equal(f.values.size, 1);
  completion.resolve(true);
  assert.equal(await resume, true, "documented limitation: remote completion does not inspect the local marker");
  decision.resolve(null); await alarm;
}
console.log("PASS observed alarm entry checks; reproduced remaining remote-completion race (Node shim)");
