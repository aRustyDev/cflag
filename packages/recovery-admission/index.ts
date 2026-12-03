export type AdmissionKind = "capture" | "control" | "report";
export interface AdmissionGate {
  begin(kind: AdmissionKind): Promise<{ id: string; generation: number } | null>;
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
  work: () => Promise<T>,
  knownOutcome: (value: T) => boolean,
): Promise<AdmissionResult<T>> {
  const lease = await gate.begin(kind);
  if (!lease) return { admitted: false };
  const value = await work();
  if (!knownOutcome(value)) return { admitted: true, value, retained: true };
  if (!await gate.finish(lease.id)) throw new Error("Recovery admission lease was not released");
  return { admitted: true, value, retained: false };
}
