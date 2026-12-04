// Node shim validates contexts before coordinator storage is consulted.
import assert from "node:assert/strict";
import { RecoveryAdmission } from "../workers/recovery/admission.ts";

let transactions = 0;
const storage = {
  sql: { exec() { return {}; } },
  transactionSync() { transactions++; throw new Error("entered transaction"); },
};
const gate = new RecoveryAdmission({ storage }, {});
const objectId = "ab".repeat(32);
const invalid = [
  { type: "facts-watermark", objectId, final: "true" },
  { type: "facts-watermark", objectId, final: true, extra: 1 },
  { type: "facts-watermark", objectId },
  { type: "facts-watermark", objectId: "a".repeat(63), final: false },
  { type: "facts-watermark", objectId: "g".repeat(64), final: false },
  { type: "facts-watermark", objectId: "A".repeat(64), final: false },
];
for (const context of invalid) await assert.rejects(gate.begin("report", context), /Invalid recovery operation context/);
await assert.rejects(gate.begin("control", { type: "facts-watermark", objectId, final: false }), /Invalid recovery operation context/);
assert.equal(transactions, 0);
for (const final of [false, true]) await assert.rejects(gate.begin("report", { type: "facts-watermark", objectId, final }), /entered transaction/);
assert.equal(transactions, 2);
const lifecycle = { type: "facts-lifecycle", objectId, action: "pause", revision: 2, operationId: "control-op" };
const badLifecycle = [
  { ...lifecycle, objectId: "a".repeat(63) },
  { ...lifecycle, action: "unexpected" },
  { ...lifecycle, revision: -1 },
  { ...lifecycle, revision: 1.5 },
  { ...lifecycle, operationId: "x".repeat(129) },
  { ...lifecycle, operationId: "bad/operation" },
  { ...lifecycle, extra: true },
];
for (const context of badLifecycle) await assert.rejects(gate.begin("control", context), /Invalid recovery operation context/);
await assert.rejects(gate.begin("report", lifecycle), /Invalid recovery operation context/);
assert.equal(transactions, 2);
await assert.rejects(gate.begin("control", lifecycle), /entered transaction/);
assert.equal(transactions, 3);
console.log("PASS watermark and lifecycle contexts reject malformed input before storage (Node shim)");
