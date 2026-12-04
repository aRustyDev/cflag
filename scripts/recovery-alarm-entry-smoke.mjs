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
  let alarmAt = null, rejectSet = false;
  const storage = { kv, async sync() {}, async deleteAlarm() { alarmAt = null; }, async getAlarm() { return alarmAt; }, async setAlarm(time) { if (rejectSet) throw new Error("alarm unavailable"); alarmAt = time; }, transactionSync(fn) { return fn(); },
    async transaction(fn) { const snapshot = new Map(values), prior = alarmAt; try { return await fn(); } catch (error) { values.clear(); for (const [key, value] of snapshot) values.set(key, value); alarmAt = prior; throw error; } },
    sql: { exec(query) { assert.match(query, /SELECT name FROM report_migrations/); return { toArray: () => [{ name: "already-migrated" }] }; } } };
  const env = { CFLAG_ENVIRONMENT: "local", CFLAG_PROJECT: "fixture", CFLAG_TEST_FAULTS: true, CFLAG_RECOVERY_TEST_GATE: true, RECOVERY_GATE: { getByName: () => gate } };
  return { catalog: new ExperimentCatalog({ storage }, env), values, env, get alarmAt() { return alarmAt; }, rejectSet(value) { rejectSet = value; } };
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

// An alarm entering while the completion RPC is pending records a durable
// frozen-fired obligation instead of reaching the coordinator or migration.
{
  const completing = deferred(), completion = deferred(); let admissions = 0, finished = 0, recorded = 0, open = false;
  const gate = { async beginCatalogRecovery() { return { id: "recovery-lease", revision: 1 }; }, completeCatalogRecovery() { completing.resolve(); return completion.promise; }, async beginCatalogAlarm() { admissions++; throw new Error("frozen alarm reached coordinator"); }, async begin() { return open ? { id: "thaw-lease", generation: 4 } : null; }, async testRecordCatalogAlarmIntent() { recorded++; return 2; }, async finish() { finished++; return true; } };
  const f = fixture(gate), resume = f.catalog.testRecoveryMigration("resume", 4);
  await completing.promise;
  assert.equal(await f.catalog.testRecoveryMigration("alarm-frozen", 0), true);
  await f.catalog.alarm();
  assert.equal(admissions, 0);
  assert.equal(await f.catalog.testRecoveryMigration("alarm-frozen-fired", 0), true);
  completion.resolve(true);
  assert.equal(await resume, true);
  const restarted = fixture(gate, f.values);
  assert.equal(await restarted.catalog.testRecoveryMigration("thaw", 0), false, "held gate cannot thaw");
  assert.equal(await restarted.catalog.testRecoveryMigration("alarm-frozen-fired", 0), true);
  open = true;
  restarted.rejectSet(true);
  await assert.rejects(restarted.catalog.testRecoveryMigration("thaw", 0), /alarm unavailable/);
  assert.equal(await restarted.catalog.testRecoveryMigration("alarm-frozen", 0), true);
  assert.equal(await restarted.catalog.testRecoveryMigration("alarm-frozen-fired", 0), true);
  assert.equal(finished, 0, "failed rearm retains the thaw lease");
  restarted.rejectSet(false);
  assert.equal(await restarted.catalog.testRecoveryMigration("thaw", 0), true);
  assert(restarted.alarmAt !== null);
  assert.equal(await restarted.catalog.testRecoveryMigration("alarm-frozen", 0), false);
  assert.equal(await restarted.catalog.testRecoveryMigration("alarm-frozen-fired", 0), false);
  assert.equal(recorded, 2); assert.equal(finished, 1);
  assert.equal(await restarted.catalog.testRecoveryMigration("thaw", 0), false, "a repeated thaw does not create a second schedule");
}

// A hold that races an admitted thaw must see its lease until the rearm and
// local freeze removal settle. A lost finish response does not erase the
// already-recorded coordinator intent or the newly scheduled alarm.
{
  const entered = deferred(), proceed = deferred(); let active = 0, intent = false;
  const gate = {
    async begin() { active++; return { id: "thaw-lease", generation: 1 }; },
    async testRecordCatalogAlarmIntent() { intent = true; entered.resolve(); await proceed.promise; return 1; },
    async finish() { active--; throw new Error("lost finish response"); },
  };
  const values = new Map([["cflag/recovery/alarm-frozen", true], ["cflag/recovery/alarm-frozen-fired", true]]);
  const f = fixture(gate, values);
  const thaw = f.catalog.testRecoveryMigration("thaw", 0);
  await entered.promise;
  assert.equal(active, 1); assert.equal(intent, true);
  assert.equal(await f.catalog.testRecoveryMigration("alarm-frozen", 0), true);
  await f.catalog.alarm();
  proceed.resolve();
  await assert.rejects(thaw, /lost finish response/);
  assert(f.alarmAt !== null); assert.equal(intent, true);
  assert.equal(await f.catalog.testRecoveryMigration("alarm-frozen", 0), false);
  assert.equal(await f.catalog.testRecoveryMigration("thaw", 0), false);
}
console.log("PASS entered alarms block reconciliation; frozen callbacks are durably rearmed (Node shim)");
