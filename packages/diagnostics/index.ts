/** Operational events are deliberately separate from the exact fact and report stores. */
export type DiagnosticCategory =
  | "enrolled" | "missing_identity" | "missing_subject_secret" | "evaluation_error"
  | "outside_enrollment_window" | "ineligible" | "schema_mismatch" | "run_mismatch"
  | "revision_mismatch" | "window_mismatch" | "unknown_variation" | "variation_mismatch";
export type SafeVariant = "control" | "treatment" | "excluded" | "unknown";
export type CaptureStatus = "ok" | "enrollment_held" | "outside_outcome_window" | "delivery_closed" | "conflict" | "invalid" | "unknown_run" | "unavailable" | "not_enrolled" | "rejected";
export interface Scope { project: string; environment: string; runId: string; policyRevision: number }
export type DiagnosticSink = (record: Readonly<Record<string, string | number | boolean | null>>) => void;

const categories = new Set<DiagnosticCategory>(["enrolled", "missing_identity", "missing_subject_secret", "evaluation_error", "outside_enrollment_window", "ineligible", "schema_mismatch", "run_mismatch", "revision_mismatch", "window_mismatch", "unknown_variation", "variation_mismatch"]);
const statuses = new Set<CaptureStatus>(["ok", "enrollment_held", "outside_outcome_window", "delivery_closed", "conflict", "invalid", "unknown_run", "unavailable", "not_enrolled", "rejected"]);
const variants = new Set<SafeVariant>(["control", "treatment", "excluded", "unknown"]);
const events = new Set(["evaluation_diagnostic", "capture_completed", "capture_failure", "capture_held", "capture_lag", "fact_storage_sample", "outcome_skipped", "report_completed", "report_failed", "report_dispatch_failed", "report_lag", "report_scheduler_tick"]);
const actionableEvents = new Set(["capture_failure", "capture_lag", "report_failed", "report_dispatch_failed", "report_lag"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const safeScope = (value: string) => /^[a-zA-Z0-9_-]{1,48}$/.test(value) ? value : "unknown";
const safeId = (value: unknown) => typeof value === "string" && uuid.test(value) ? value : "unknown";
const safeNumber = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const defaultSink: DiagnosticSink = record => console.log(JSON.stringify(record));

/** Build a fresh allowlisted record; never forward arbitrary objects, errors, or fact bodies. */
export function emitDiagnostic(input: {
  event: string; scope: Scope; correlationId?: string; jobId?: string;
  category?: DiagnosticCategory; observedRevision?: number | null; observedVariant?: SafeVariant;
  status?: CaptureStatus; kind?: "experience" | "conversion"; trigger?: "manual" | "cron";
  phase?: "interim" | "final"; durationMs?: number; queueLagMs?: number; attempt?: number; watermark?: number; databaseBytes?: number; observedAtMs?: number;
}, sink: DiagnosticSink = defaultSink): void {
  try {
    if (!events.has(input.event)) return;
    const record: Record<string, string | number | boolean | null> = {
      event: input.event,
      project: safeScope(input.scope.project), environment: safeScope(input.scope.environment),
      runId: safeId(input.scope.runId), policyRevision: safeNumber(input.scope.policyRevision),
    };
    if (actionableEvents.has(input.event)) record.alert = true;
    if (input.correlationId !== undefined) record.correlationId = safeId(input.correlationId);
    if (input.jobId !== undefined) record.jobId = safeId(input.jobId);
    if (input.category !== undefined) record.category = categories.has(input.category) ? input.category : "evaluation_error";
    if (input.observedRevision !== undefined) record.observedRevision = safeNumber(input.observedRevision);
    if (input.observedVariant !== undefined) record.observedVariant = variants.has(input.observedVariant) ? input.observedVariant : "unknown";
    if (input.status !== undefined) record.status = statuses.has(input.status) ? input.status : "unavailable";
    if (input.kind === "experience" || input.kind === "conversion") record.kind = input.kind;
    if (input.trigger === "manual" || input.trigger === "cron") record.trigger = input.trigger;
    if (input.phase === "interim" || input.phase === "final") record.phase = input.phase;
    for (const key of ["durationMs", "queueLagMs", "attempt", "watermark", "databaseBytes", "observedAtMs"] as const) {
      if (input[key] !== undefined) record[key] = safeNumber(input[key]);
    }
    // A diagnostic sink is never allowed to affect the operation it observes.
    const result = sink(record) as unknown;
    if (result && typeof (result as PromiseLike<unknown>).then === "function") Promise.resolve(result).catch(() => {});
  } catch { /* Logging is best effort; preserve the application result. */ }
}

export function safeVariant(value: unknown): SafeVariant {
  return value === "control" || value === "treatment" || value === "excluded" ? value : "unknown";
}
