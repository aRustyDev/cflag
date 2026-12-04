// This Node shim checks early denial only; it does not emulate a hosted DO.
import assert from "node:assert/strict";
import { RecoveryAdmission } from "../workers/recovery/admission.ts";

for (const value of [undefined, false, null, "true", 1]) {
  const storage = { sql: { exec() { return {}; } }, transactionSync() { throw new Error("unexpected transaction"); }, async sync() { throw new Error("unexpected sync"); } };
  const gate = new RecoveryAdmission({ storage }, { CFLAG_RECOVERY_TEST_CONTROLS: value });
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal(await gate.open(0), false);
  assert.equal(await gate.finish(id), false);
  assert.equal(await gate.completeCapture(id, [1]), false);
  assert.equal(await gate.beginCatalogRecovery(0), null);
  assert.equal(await gate.completeCatalogRecovery(id, 1), false);
  assert.equal(await gate.testRecordCatalogAlarmIntent(id), null);
  assert.equal(await gate.testClaimReservedReport(id, 0, id), false);
  assert.equal(await gate.testCompleteReservedReport(id, 0, id), false);
}
console.log("PASS missing, false and malformed controls cannot reopen or release recovery work (Node shim)");
