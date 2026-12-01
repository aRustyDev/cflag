import type { Capture } from "../api";
import { assign } from "./assignment";

type Decision = Awaited<ReturnType<typeof assign>>;
type Operation = { kind: "experience"; decision: Decision; eventId: string; occurredAtMs: number } | { kind: "conversion"; runId: string; subjectKey: string; policyRevision: number; eventId: string; occurredAtMs: number };
interface Env { FLAGS: Flagship; CFLAG_CAPTURE: Service<Capture> }

async function inputDigest(value: unknown): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function fixtureAction(request: Request, env: Env, kind: "experience" | "conversion"): Promise<Response> {
  let input: unknown;
  try { input = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
  if (typeof input !== "object" || input === null || !("operationId" in input) || typeof input.operationId !== "string" || !input.operationId) return new Response("Invalid operation", { status: 400 });
  const operationId = input.operationId;
  let proposed: Operation;
  let digest: string;
  if (kind === "experience") {
    if (!("userId" in input) || typeof input.userId !== "string" || !input.userId || !("coveragePct" in input) || (input.coveragePct !== 40 && input.coveragePct !== 100)) return new Response("Invalid experience", { status: 400 });
    digest = await inputDigest([kind, input.userId, input.coveragePct]);
    const existing = await env.CFLAG_CAPTURE.getFixtureOperation(operationId);
    if (existing) {
      proposed = JSON.parse(existing.record) as Operation;
    } else {
      const decision = await assign(env.FLAGS, input.userId, input.coveragePct);
      proposed = { kind, decision, eventId: JSON.stringify([operationId, decision.enrollment?.runId ?? "baseline", "exposure"]), occurredAtMs: Date.now() };
    }
  } else {
    if (!("experienceOperationId" in input) || typeof input.experienceOperationId !== "string" || !input.experienceOperationId) return new Response("Invalid conversion", { status: 400 });
    digest = await inputDigest([kind, input.experienceOperationId]);
    const experience = await env.CFLAG_CAPTURE.getFixtureOperation(input.experienceOperationId);
    if (!experience?.completed) return new Response("Experience not completed", { status: 409 });
    const prior = JSON.parse(experience.record) as Operation;
    if (prior.kind !== "experience" || !prior.decision.enrollment) return new Response("Experience not enrolled", { status: 409 });
    const { runId, subjectKey, policyRevision } = prior.decision.enrollment;
    proposed = { kind, runId, subjectKey, policyRevision, eventId: JSON.stringify([operationId, runId, "outcome"]), occurredAtMs: Date.now() };
  }
  const reserved = await env.CFLAG_CAPTURE.reserveFixtureOperation(operationId, digest, JSON.stringify(proposed));
  if (!reserved.ok) return new Response("Operation conflict", { status: 409 });
  const record = JSON.parse(reserved.record) as Operation;
  let receipt = null;
  try {
    if (record.kind === "experience" && record.decision.enrollment) {
      const { runId, subjectKey, policyRevision, arm } = record.decision.enrollment;
      receipt = await env.CFLAG_CAPTURE.append(runId, [{ schemaVersion: 1, eventId: record.eventId, occurredAtMs: record.occurredAtMs, kind: "exposure", subjectKey, policyRevision, arm }]);
    } else if (record.kind === "conversion") {
      receipt = await env.CFLAG_CAPTURE.append(record.runId, [{ schemaVersion: 1, eventId: record.eventId, occurredAtMs: record.occurredAtMs, kind: "outcome", subjectKey: record.subjectKey, policyRevision: record.policyRevision, conversionEvent: "converted" }]);
    }
    if (receipt && !receipt.ok) return new Response("Capture failed", { status: 503 });
    await env.CFLAG_CAPTURE.completeFixtureOperation(operationId);
  } catch { return new Response("Capture failed", { status: 503 }); }
  return Response.json({ record, receipt });
}
