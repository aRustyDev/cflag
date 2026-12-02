import assert from "node:assert/strict";
import { RETENTION_MS, retentionDecision } from "../packages/retention/index.ts";

const verified = 1700000000000;
const evidence = { nowMs: verified + RETENTION_MS, finalizesAtMs: verified - 1000, finalVerifiedAtMs: verified,
  verifiedSnapshotId: "snapshot", latestSnapshotId: "snapshot", latestSnapshotPhase: "final", pendingJobs: 0,
  unresolvedPublication: false, unresolvedLifecycle: false, unresolvedReplayOrReview: false, unresolvedExports: false, unassignedOperations: 0 };
assert.deepEqual(retentionDecision(evidence), { eligible: true, expiresAtMs: verified + RETENTION_MS });
for (const [change, reason] of [
  [{ nowMs: verified + RETENTION_MS - 1 }, "retention_window_open"],
  [{ finalizesAtMs: evidence.nowMs + 1 }, "active_run"],
  [{ latestSnapshotPhase: "interim" }, "final_verification_required"],
  [{ latestSnapshotId: "different" }, "final_verification_required"],
  [{ finalVerifiedAtMs: null }, "final_verification_required"],
  [{ finalVerifiedAtMs: verified - 2000 }, "final_verification_required"],
  [{ pendingJobs: 1 }, "pending_reports"],
  [{ unresolvedPublication: true }, "unresolved_authority"],
  [{ unresolvedLifecycle: true }, "unresolved_authority"],
  [{ unresolvedReplayOrReview: true }, "open_obligations"],
  [{ unresolvedExports: true }, "unresolved_exports"],
  [{ unassignedOperations: 1 }, "unassigned_operations"],
  [{ pendingJobs: -1 }, "invalid_evidence"],
]) assert.deepEqual(retentionDecision({ ...evidence, ...change }), { eligible: false, reason });
console.log("PASS retention boundary and dependency preflight");
