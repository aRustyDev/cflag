import assert from "node:assert/strict";
import { compareCaptureEvidence } from "../packages/recovery-admission/reconcile.ts";

const scope = { runId: "run", producerId: "producer" };
const first = { eventRef: "a".repeat(64), factDigest: "b".repeat(64), sequence: 1 };
const second = { eventRef: "c".repeat(64), factDigest: "d".repeat(64), sequence: 2 };
const evidence = { cursor: 1, operationId: "synthetic", recordedAtMs: 1, generation: 0, context: { type: "capture", ...scope, events: [{ eventRef: first.eventRef, factDigest: first.factDigest }, { eventRef: second.eventRef, factDigest: second.factDigest }] }, sequences: [1, 2] };
assert.deepEqual(compareCaptureEvidence(evidence, scope, [first, second], true), { matched: true, issues: [] });
assert.deepEqual(compareCaptureEvidence(evidence, scope, [first], true).issues, [{ index: 1, reason: "missing" }]);
assert.deepEqual(compareCaptureEvidence(evidence, scope, [first, { ...second, factDigest: "e".repeat(64), sequence: 3 }], true).issues, [{ index: 1, reason: "digest_mismatch" }, { index: 1, reason: "sequence_mismatch" }]);
assert.deepEqual(compareCaptureEvidence(evidence, scope, [first, second, second], true).issues, [{ index: 1, reason: "ambiguous" }]);
assert.deepEqual(compareCaptureEvidence(evidence, scope, [first, second], false).issues, [{ index: null, reason: "incomplete_scan" }]);
assert.deepEqual(compareCaptureEvidence(evidence, { ...scope, runId: "other" }, [first, second], true).issues, [{ index: null, reason: "scope_mismatch" }]);
assert.throws(() => compareCaptureEvidence({ ...evidence, sequences: [1] }, scope, [first, second], true), /Invalid capture evidence/);
console.log("PASS capture evidence comparison rejects missing, mismatched, ambiguous and incomplete observations");
