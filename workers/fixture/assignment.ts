import runs from "./runs.json";

interface Policy {
  schemaVersion: number;
  runId: string;
  policyRevision: number;
  arm: string;
  startsAtMs: number;
  endsAtMs: number;
}

export async function assign(flags: Flagship, userId: string | undefined, coveragePct: 100 | 40) {
  if (!userId) return { experience: "baseline", enrollment: null, reason: "missing_identity" };
  const run = runs[String(coveragePct) as "100" | "40"];
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode("cflag-local-fixture-key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(["cflag", "local", userId])));
  const subjectKey = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const fallback: Policy = { schemaVersion: run.schemaVersion, runId: run.runId, policyRevision: run.policyRevision, arm: "excluded", startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs };
  let result: FlagshipEvaluationDetails<Policy>;
  try {
    result = await flags.getObjectDetails(run.flagKey, fallback, { targetingKey: subjectKey });
  } catch {
    return { experience: "baseline", enrollment: null, reason: "evaluation_error" };
  }
  const policy = result.value;
  const now = Date.now();
  const eligibleReason = result.reason === "SPLIT" || (coveragePct === 100 && result.reason === "TARGETING_MATCH" && result.variant === "treatment");
  if (result.errorCode || !eligibleReason || !policy || policy.schemaVersion !== run.schemaVersion ||
      policy.runId !== run.runId || policy.policyRevision !== run.policyRevision ||
      policy.startsAtMs !== run.startsAtMs || policy.endsAtMs !== run.endsAtMs ||
      now < run.startsAtMs || now >= run.endsAtMs ||
      (policy.arm !== "control" && policy.arm !== "treatment") || result.variant !== policy.arm) {
    return { experience: "baseline", enrollment: null, reason: result.errorCode ?? result.reason ?? "invalid_policy" };
  }
  return { experience: policy.arm, enrollment: { subjectKey, runId: policy.runId, policyRevision: policy.policyRevision, arm: policy.arm }, reason: result.reason };
}
