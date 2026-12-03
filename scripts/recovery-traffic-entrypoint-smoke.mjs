// Run with: node --experimental-loader ./scripts/production-runtime-hold-loader.mjs scripts/recovery-traffic-entrypoint-smoke.mjs
import assert from "node:assert/strict";
import { RecoveryTraffic } from "../workers/recovery/traffic-entrypoint.ts";

const calls = [];
let fail = false;
const gate = {
  async begin(...args) { calls.push(["begin", ...args]); if (fail) throw new Error("coordinator unavailable"); return { id: "operation", generation: 7 }; },
  async finish(...args) { calls.push(["finish", ...args]); if (fail) throw new Error("completion uncertain"); return true; },
  async completeCapture(...args) { calls.push(["completeCapture", ...args]); return true; },
  async selectScheduledJob(...args) { calls.push(["selectScheduledJob", ...args]); return true; },
  async beginCatalogAlarm(...args) { calls.push(["beginCatalogAlarm", ...args]); return null; },
};
const names = [];
const service = new RecoveryTraffic({}, { CFLAG_PROJECT: "project", CFLAG_ENVIRONMENT: "staging", RECOVERY_COORDINATOR: { getByName(name) { names.push(name); return gate; } } });
for (const method of ["hold", "open", "outstanding", "testApproveRecovery", "testBeginRecovery", "testCompleteRetirement", "beginCatalogRecovery", "completeCatalogRecovery"]) {
  assert.equal(typeof service[method], "undefined", `${method} must not be on the traffic surface`);
}
const context = { type: "capture", runId: "run", producerId: "producer" };
assert.deepEqual(await service.begin("capture", context), { id: "operation", generation: 7 });
assert.equal(await service.completeCapture("operation", [1, 2]), true);
assert.equal(await service.selectScheduledJob("job-lease", "job"), true);
assert.equal(await service.beginCatalogAlarm(), null);
assert.equal(await service.finish("control-lease"), true);
assert.deepEqual(names, Array(5).fill("recovery/project/staging"));
assert.deepEqual(calls, [["begin", "capture", context], ["completeCapture", "operation", [1, 2]], ["selectScheduledJob", "job-lease", "job"], ["beginCatalogAlarm"], ["finish", "control-lease"]]);
fail = true;
await assert.rejects(service.begin("control"), /coordinator unavailable/);
await assert.rejects(service.finish("uncertain"), /completion uncertain/);
assert.equal(calls.filter(call => call[0] === "finish").length, 2, "failures must not trigger a second release");
const invalid = new RecoveryTraffic({}, { CFLAG_PROJECT: "bad/scope", CFLAG_ENVIRONMENT: "staging", RECOVERY_COORDINATOR: { getByName() { throw new Error("must not look up invalid scope"); } } });
await assert.rejects(invalid.begin("control"), /cannot contain/);
console.log("PASS narrow traffic surface, fixed scope, forwarding and coordinator failure propagation (Node shim)");
