import type { CaptureEvidence } from "../../workers/recovery/admission";

export type ObservedCaptureFact = { eventRef: string; factDigest: string; sequence: number };
export type CaptureEvidenceIssue = { index: number | null; reason: "scope_mismatch" | "incomplete_scan" | "missing" | "ambiguous" | "digest_mismatch" | "sequence_mismatch" };

/**
 * Compare one evidence record with a complete, trusted scan of one run and
 * producer. A matching result is not authority to clear a lease or reopen.
 */
export function compareCaptureEvidence(
  record: CaptureEvidence,
  scope: { runId: string; producerId: string },
  observed: ObservedCaptureFact[],
  completeScan: boolean,
): { matched: boolean; issues: CaptureEvidenceIssue[] } {
  const events = record.context.events;
  if (record.context.type !== "capture" || !Array.isArray(events) || !events.length || events.length > 50 || !Array.isArray(record.sequences) || events.length !== record.sequences.length || !Array.isArray(observed)) throw new Error("Invalid capture evidence");
  const hash = /^[0-9a-f]{64}$/;
  if (events.some((event, index) => !hash.test(event.eventRef) || !hash.test(event.factDigest) || !Number.isSafeInteger(record.sequences[index]) || record.sequences[index] < 1)) throw new Error("Invalid capture evidence");
  if (observed.some(fact => !hash.test(fact.eventRef) || !hash.test(fact.factDigest) || !Number.isSafeInteger(fact.sequence) || fact.sequence < 1)) throw new Error("Invalid observed capture fact");
  const issues: CaptureEvidenceIssue[] = [];
  if (scope.runId !== record.context.runId || scope.producerId !== record.context.producerId) issues.push({ index: null, reason: "scope_mismatch" });
  if (completeScan !== true) issues.push({ index: null, reason: "incomplete_scan" });
  if (issues.length) return { matched: false, issues };
  const byReference = new Map<string, ObservedCaptureFact[]>();
  for (const fact of observed) {
    const entries = byReference.get(fact.eventRef) ?? [];
    entries.push(fact);
    byReference.set(fact.eventRef, entries);
  }
  events.forEach((event, index) => {
    const entries = byReference.get(event.eventRef) ?? [];
    if (!entries.length) issues.push({ index, reason: "missing" });
    else if (entries.length !== 1) issues.push({ index, reason: "ambiguous" });
    else {
      if (entries[0].factDigest !== event.factDigest) issues.push({ index, reason: "digest_mismatch" });
      if (entries[0].sequence !== record.sequences[index]) issues.push({ index, reason: "sequence_mismatch" });
    }
  });
  return { matched: issues.length === 0, issues };
}
