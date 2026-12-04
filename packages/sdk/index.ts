import type { Capture } from "../../workers/api";
import { safeVariant, type DiagnosticCategory, type SafeVariant } from "../diagnostics/index.ts";

export interface RunConfig {
  flagKey: string; runId: string; policyRevision: number; startsAtMs: number;
  endsAtMs: number; coveragePct: number; conversionEvent: string;
  project: string; environment: string;
}
type Policy = { schemaVersion: number; runId: string; policyRevision: number; arm: string; startsAtMs: number; endsAtMs: number };
export type Enrollment = { subjectKey: string; runId: string; policyRevision: number; arm: "control" | "treatment" };
export type Decision = { experience: "baseline" | "control" | "treatment"; enrollment: Enrollment | null; reason: string };
export type EvaluationEvidence = { category: DiagnosticCategory; observedRevision: number | null; observedVariant: SafeVariant };

export async function evaluate(flags: Flagship, config: RunConfig, secret: string, userId?: string, observer?: (evidence: EvaluationEvidence) => void): Promise<Decision> {
  let evidence: EvaluationEvidence = { category: "evaluation_error", observedRevision: null, observedVariant: "unknown" };
  const notify = (category: DiagnosticCategory) => {
    try {
      const result = observer?.({ ...evidence, category }) as unknown;
      if (result && typeof (result as PromiseLike<unknown>).then === "function") Promise.resolve(result).catch(() => {});
    } catch { /* Observability must not affect evaluation. */ }
  };
  const baseline = (reason: string, category: DiagnosticCategory = reason as DiagnosticCategory): Decision => {
    notify(category);
    return { experience: "baseline", enrollment: null, reason };
  };
  if (!userId) return baseline("missing_identity");
  if (!secret) return baseline("missing_subject_secret");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const hash = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify([config.project, config.environment, userId])));
  const subjectKey = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  const fallback: Policy = { schemaVersion: 1, runId: config.runId, policyRevision: config.policyRevision, arm: "excluded", startsAtMs: config.startsAtMs, endsAtMs: config.endsAtMs };
  let result: FlagshipEvaluationDetails<Policy>;
  try { result = await flags.getObjectDetails(config.flagKey, fallback, { targetingKey: subjectKey }); }
  catch { return baseline("evaluation_error"); }
  const policy = result.value;
  evidence = { category: "evaluation_error", observedRevision: Number.isSafeInteger(policy?.policyRevision) && policy.policyRevision >= 0 ? policy.policyRevision : null, observedVariant: safeVariant(result.variant) };
  if (result.errorCode) return baseline("evaluation_error");
  if (Date.now() < config.startsAtMs || Date.now() >= config.endsAtMs) return baseline("outside_enrollment_window");
  if (result.reason !== "SPLIT" && !(config.coveragePct === 100 && result.reason === "TARGETING_MATCH" && result.variant === "treatment")) return baseline("ineligible");
  if (!policy || policy.schemaVersion !== 1) return baseline("policy_mismatch", "schema_mismatch");
  if (policy.runId !== config.runId) return baseline("policy_mismatch", "run_mismatch");
  if (policy.policyRevision !== config.policyRevision) return baseline("policy_mismatch", "revision_mismatch");
  if (policy.startsAtMs !== config.startsAtMs || policy.endsAtMs !== config.endsAtMs) return baseline("policy_mismatch", "window_mismatch");
  if (policy.arm !== "control" && policy.arm !== "treatment") return baseline("policy_mismatch", "unknown_variation");
  if (result.variant !== policy.arm) return baseline("policy_mismatch", "variation_mismatch");
  notify("enrolled");
  return { experience: policy.arm, enrollment: { subjectKey, runId: config.runId, policyRevision: config.policyRevision, arm: policy.arm }, reason: "enrolled" };
}

export function eventId(operationId: string, runId: string, kind: "exposure" | "outcome"): string {
  return JSON.stringify([operationId, runId, kind]);
}
export async function exposure(capture: Service<Capture>, enrollment: Enrollment, id: string, occurredAtMs: number, interrupt = false) {
  return capture.append(enrollment.runId, [{ schemaVersion: 1, eventId: id, occurredAtMs, kind: "exposure", subjectKey: enrollment.subjectKey, policyRevision: enrollment.policyRevision, arm: enrollment.arm }], interrupt);
}
export async function outcome(capture: Service<Capture>, enrollment: Enrollment, metric: string, id: string, occurredAtMs: number) {
  return capture.append(enrollment.runId, [{ schemaVersion: 1, eventId: id, occurredAtMs, kind: "outcome", subjectKey: enrollment.subjectKey, policyRevision: enrollment.policyRevision, conversionEvent: metric }]);
}
