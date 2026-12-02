/** The pilot retains facts and report dependencies for seven days after final verification. */
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface RetentionEvidence {
  nowMs: number;
  finalizesAtMs: number;
  finalVerifiedAtMs: number | null;
  verifiedSnapshotId: string | null;
  latestSnapshotId: string | null;
  latestSnapshotPhase: "interim" | "final" | null;
  pendingJobs: number;
  unresolvedPublication: boolean;
  unresolvedLifecycle: boolean;
  unresolvedReplayOrReview: boolean;
  unresolvedExports: boolean;
  unassignedOperations: number;
}

export type RetentionDecision = { eligible: true; expiresAtMs: number } | { eligible: false; reason: string };

/** Pure preflight; callers must recheck under the catalog's transaction before marking retirement. */
export function retentionDecision(e: RetentionEvidence): RetentionDecision {
  if (!Number.isSafeInteger(e.nowMs) || !Number.isSafeInteger(e.finalizesAtMs) || e.nowMs < 0 || e.finalizesAtMs < 0 ||
      !Number.isSafeInteger(e.pendingJobs) || e.pendingJobs < 0 || !Number.isSafeInteger(e.unassignedOperations) || e.unassignedOperations < 0) return { eligible: false, reason: "invalid_evidence" };
  if (e.nowMs < e.finalizesAtMs) return { eligible: false, reason: "active_run" };
  if (e.latestSnapshotPhase !== "final" || !e.verifiedSnapshotId || e.latestSnapshotId !== e.verifiedSnapshotId ||
      e.finalVerifiedAtMs === null || !Number.isSafeInteger(e.finalVerifiedAtMs) || e.finalVerifiedAtMs < e.finalizesAtMs || e.finalVerifiedAtMs > e.nowMs) return { eligible: false, reason: "final_verification_required" };
  const expiresAtMs = e.finalVerifiedAtMs + RETENTION_MS;
  if (!Number.isSafeInteger(expiresAtMs)) return { eligible: false, reason: "invalid_evidence" };
  if (e.nowMs < expiresAtMs) return { eligible: false, reason: "retention_window_open" };
  if (e.pendingJobs) return { eligible: false, reason: "pending_reports" };
  if (e.unresolvedPublication || e.unresolvedLifecycle) return { eligible: false, reason: "unresolved_authority" };
  if (e.unresolvedReplayOrReview) return { eligible: false, reason: "open_obligations" };
  if (e.unresolvedExports) return { eligible: false, reason: "unresolved_exports" };
  if (e.unassignedOperations) return { eligible: false, reason: "unassigned_operations" };
  return { eligible: true, expiresAtMs };
}
