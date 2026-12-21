import { DurableObject } from "cloudflare:workers";
import type { Capture } from "../api";
import { scopeName } from "../names";
import { evaluate, eventId, exposure, outcome, type Decision, type RunConfig } from "../../packages/sdk";

type ExperienceRecord = { kind: "experience"; decision: Decision; eventId: string; occurredAtMs: number; conversionEvent?: string };
type CaptureSkip = "not_enrolled" | "outside_outcome_window" | "delivery_closed" | "rejected";
type ConversionRecord = { kind: "conversion"; enrollment: Decision["enrollment"]; metric: string | null; eventId: string | null; occurredAtMs: number; captureStatus?: CaptureSkip };
type RecordData = ExperienceRecord | ConversionRecord;
interface Env { FLAGS: Flagship; CFLAG_CAPTURE: Service<Capture>; FIXTURE_OPERATIONS: DurableObjectNamespace<FixtureOperations>; CFLAG_MANAGED_RUN: RunConfig | null; CFLAG_SUBJECT_SECRET: string; CFLAG_TEST_FAULTS: boolean }

async function observeFixture<T>(operation: "reserve" | "complete", run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let outcome: "accepted" | "rejected" | "applied" | "noop" | "error" = "error";
  try { const result = await run(); outcome = operation === "complete" ? (result === true ? "applied" : "noop") : result === null ? "rejected" : "accepted"; return result; }
  finally {
    try { console.log(JSON.stringify({ event: "fixture_operation", role: "fixture", operation, outcome, duration_ms: Math.max(0, Date.now() - started) })); }
    catch { /* Observation cannot change fixture effects. */ }
  }
}

export class FixtureOperations extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, record TEXT NOT NULL, effect INTEGER NOT NULL DEFAULT 0)");
  }
  async get(id: string) { return this.ctx.storage.sql.exec<{ digest: string; record: string; effect: number }>("SELECT digest, record, effect FROM operations WHERE id = ?", id).toArray()[0] ?? null; }
  async reserve(id: string, digest: string, record: string) {
    return observeFixture("reserve", async () => this.ctx.storage.transactionSync(() => {
      const old = this.ctx.storage.sql.exec<{ digest: string; record: string; effect: number }>("SELECT digest, record, effect FROM operations WHERE id = ?", id).toArray()[0];
      if (old) return old.digest === digest ? old : null;
      this.ctx.storage.sql.exec("INSERT INTO operations (id, digest, record) VALUES (?, ?, ?)", id, digest, record);
      return { digest, record, effect: 0 };
    }));
  }
  async complete(id: string): Promise<void> {
    await observeFixture("complete", async () => this.ctx.storage.sql.exec("UPDATE operations SET effect = 1 WHERE id = ? AND effect = 0 RETURNING effect", id).toArray().length === 1);
  }
  async skipCapture(id: string, status: CaptureSkip) {
    return this.ctx.storage.transactionSync(() => {
      const { record } = this.ctx.storage.sql.exec<{ record: string }>("SELECT record FROM operations WHERE id = ?", id).one();
      const saved = JSON.parse(record) as ConversionRecord;
      if (!saved.captureStatus) {
        saved.captureStatus = status;
        this.ctx.storage.sql.exec("UPDATE operations SET record = ? WHERE id = ?", JSON.stringify(saved), id);
      }
      return saved;
    });
  }
}

async function operationDigest(parts: (string | null)[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function matchesLegacyDigest(stored: { record: string; digest: string }, kind: string, input: string | null) {
  const { eventId } = JSON.parse(stored.record) as RecordData;
  if (!eventId) return false;
  const [, runId] = JSON.parse(eventId) as [string, string];
  return stored.digest === await operationDigest([kind, runId, input]);
}

function baselineOutcome(reason: string): string {
  switch (reason) {
    case "missing_identity": return "baseline_missing_identity";
    case "missing_subject_secret": return "baseline_missing_subject_secret";
    case "evaluation_error": return "baseline_evaluation_error";
    case "outside_enrollment_window": return "baseline_outside_enrollment_window";
    case "ineligible": return "baseline_ineligible";
    case "policy_mismatch": return "baseline_policy_mismatch";
    default: return "baseline_other";
  }
}

function captureSkipOutcome(status: CaptureSkip | undefined): string {
  switch (status) {
    case "not_enrolled": return "skipped_not_enrolled";
    case "outside_outcome_window": return "skipped_outside_outcome_window";
    case "delivery_closed": return "skipped_delivery_closed";
    default: return "skipped_rejected";
  }
}

export async function managedAction(request: Request, env: Env, kind: "experience" | "conversion"): Promise<Response> {
  const started = Date.now();
  let outcome: string = "error";
  const observation: { outcome?: string } = {};
  try {
    const response = await managedActionInternal(request, env, kind, observation);
    outcome = response.status < 400 ? observation.outcome ?? "success" : response.status < 500 ? "rejected" : "unavailable";
    return response;
  } finally {
    try { console.log(JSON.stringify({ event: "application_action", role: "application", operation: kind === "experience" ? "experience" : "conversion", outcome, duration_ms: Math.max(0, Date.now() - started) })); }
    catch { /* Observation cannot change application behavior. */ }
  }
}

async function managedActionInternal(request: Request, env: Env, kind: "experience" | "conversion", observation: { outcome?: string }): Promise<Response> {
  const config = env.CFLAG_MANAGED_RUN;
  if (!config) return new Response("Run not configured", { status: 503 });
  let input: { operationId?: string; userId?: string; experienceOperationId?: string };
  try { input = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
  if (!input || typeof input.operationId !== "string" || !input.operationId) return new Response("Invalid operation", { status: 400 });
  if (kind === "conversion" && (typeof input.experienceOperationId !== "string" || !input.experienceOperationId)) return new Response("Invalid conversion", { status: 400 });
  if (kind === "experience" && input.userId !== undefined && typeof input.userId !== "string") return new Response("Invalid identity", { status: 400 });
  const store = env.FIXTURE_OPERATIONS.getByName(scopeName(config.project, config.environment));
  const requestInput = kind === "experience" ? input.userId ?? null : input.experienceOperationId!;
  const digest = await operationDigest([kind, requestInput]);
  let stored = await store.get(input.operationId);
  if (stored && stored.digest !== digest && !await matchesLegacyDigest(stored, kind, requestInput)) return new Response("Operation conflict", { status: 409 });
  if (!stored) {
    let record: RecordData;
    if (kind === "experience") {
      const decision = await evaluate(env.FLAGS, config, env.CFLAG_SUBJECT_SECRET, input.userId);
      record = { kind, decision, conversionEvent: config.conversionEvent, eventId: eventId(input.operationId, config.runId, "exposure"), occurredAtMs: Date.now() };
    } else {
      const prior = await store.get(input.experienceOperationId!);
      if (!prior?.effect) return new Response("Experience not completed", { status: 409 });
      const experience = JSON.parse(prior.record) as RecordData;
      if (experience.kind !== "experience") return new Response("Invalid experience", { status: 409 });
      const enrollment = experience.decision.enrollment;
      const occurredAtMs = Date.now();
      let metric = null;
      if (enrollment) {
        try {
          metric = experience.conversionEvent ?? await env.CFLAG_CAPTURE.conversionMetric(enrollment.runId);
        } catch {
          return new Response("Capture metadata unavailable", { status: 503 });
        }
      }
      record = { kind, enrollment, metric, occurredAtMs,
        eventId: enrollment ? eventId(input.operationId, enrollment.runId, "outcome") : null,
        ...(!enrollment ? { captureStatus: "not_enrolled" as const } : !metric ? { captureStatus: "rejected" as const } : {}),
      };
    }
    const reserved = await store.reserve(input.operationId, digest, JSON.stringify(record));
    if (!reserved) return new Response("Operation conflict", { status: 409 });
    stored = reserved;
  }
  const record = JSON.parse(stored.record) as RecordData;
  const fault = env.CFLAG_TEST_FAULTS ? request.headers.get("X-Cflag-Test-Fault") : null;
  try {
    let receipt = null;
    if (record.kind === "conversion") {
      if (!stored.effect) await store.complete(input.operationId);
      if (record.captureStatus) {
        observation.outcome = captureSkipOutcome(record.captureStatus);
        return Response.json({ record, receipt });
      }
      if (!record.enrollment || !record.metric || !record.eventId) throw new Error("Missing outcome context");
      receipt = await outcome(env.CFLAG_CAPTURE, record.enrollment, record.metric, record.eventId, record.occurredAtMs);
      if (!receipt.ok) {
        const status = receipt.reason ?? "rejected";
        const skipped = await store.skipCapture(input.operationId, status);
        observation.outcome = captureSkipOutcome(skipped.captureStatus);
        return Response.json({ record: skipped, receipt: null });
      }
    } else if (record.decision.enrollment) {
      receipt = await exposure(env.CFLAG_CAPTURE, record.decision.enrollment, record.eventId, record.occurredAtMs, fault === "before_commit");
      if (!receipt.ok) throw new Error("Capture rejected");
    } else {
      observation.outcome = baselineOutcome(record.decision.reason);
    }
    if (receipt && fault === "lost_reply") throw new Error("Injected lost reply");
    if (record.kind === "experience" && !stored.effect) await store.complete(input.operationId);
    return Response.json({ record, receipt });
  } catch {
    return new Response("Capture failed", { status: 503 });
  }
}
