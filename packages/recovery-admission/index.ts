export type AdmissionKind = "capture" | "control" | "report";
export type AdmissionLease = { id: string; generation: number };
export type CaptureFingerprint = { eventRef: string; factDigest: string };
export type AdmissionContext =
  | { type: "capture"; runId: string; producerId: string; events?: CaptureFingerprint[] }
  | { type: "facts-append"; objectId: string; runId: string; producerId: string; events: CaptureFingerprint[] }
  | { type: "report-job"; jobId: string }
  | { type: "facts-watermark"; objectId: string; final: boolean }
  | { type: "facts-lifecycle"; objectId: string; action: "pause" | "resume" | "stop" | "rollback"; revision: number; operationId: string }
  | { type: "report-schedule"; scheduledAtMs: number; jobId?: string }
  | { type: "retirement"; runId: string }
  | { type: "catalog-alarm" | "catalog-recovery" };

/** This fingerprint is pseudonymous, not a privacy or authorization boundary. */
export async function captureEventReference(producerId: string, eventId: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([producerId, eventId]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
export interface AdmissionGate {
  begin(kind: AdmissionKind, context?: AdmissionContext): Promise<AdmissionLease | null>;
  finish(id: string): Promise<boolean>;
}
export type AdmissionResult<T> =
  | { admitted: false }
  | { admitted: true; value: T; retained: boolean };

/**
 * Keep a durable admission record until the caller can establish a known
 * outcome. A rejected call, unknown result, or failed release must not be
 * interpreted as a completed operation.
 */
export async function withAdmission<T>(
  gate: AdmissionGate,
  kind: AdmissionKind,
  work: (lease: AdmissionLease) => Promise<T>,
  knownOutcome: (value: T) => boolean,
  context?: AdmissionContext,
): Promise<AdmissionResult<T>> {
  const lease = await gate.begin(kind, context);
  if (!lease) return { admitted: false };
  const value = await work(lease);
  if (!knownOutcome(value)) return { admitted: true, value, retained: true };
  if (!await gate.finish(lease.id)) throw new Error("Recovery admission lease was not released");
  return { admitted: true, value, retained: false };
}
