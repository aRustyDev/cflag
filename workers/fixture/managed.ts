import { DurableObject } from "cloudflare:workers";
import type { Capture } from "../api";
import { evaluate, eventId, exposure, outcome, type Decision, type RunConfig } from "../../packages/sdk";

type RecordData = { kind: "experience"; decision: Decision; eventId: string; occurredAtMs: number } | { kind: "conversion"; enrollment: NonNullable<Decision["enrollment"]>; metric: string; eventId: string; occurredAtMs: number };
interface Env { FLAGS: Flagship; CFLAG_CAPTURE: Service<Capture>; FIXTURE_OPERATIONS: DurableObjectNamespace<FixtureOperations>; CFLAG_MANAGED_RUN: RunConfig | null; CFLAG_SUBJECT_SECRET: string; CFLAG_TEST_FAULTS: boolean }

export class FixtureOperations extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, record TEXT NOT NULL, effect INTEGER NOT NULL DEFAULT 0)");
  }
  async get(id: string) { return this.ctx.storage.sql.exec<{ digest: string; record: string; effect: number }>("SELECT digest, record, effect FROM operations WHERE id = ?", id).toArray()[0] ?? null; }
  async reserve(id: string, digest: string, record: string) {
    return this.ctx.storage.transactionSync(() => {
      const old = this.ctx.storage.sql.exec<{ digest: string; record: string; effect: number }>("SELECT digest, record, effect FROM operations WHERE id = ?", id).toArray()[0];
      if (old) return old.digest === digest ? old : null;
      this.ctx.storage.sql.exec("INSERT INTO operations (id, digest, record) VALUES (?, ?, ?)", id, digest, record);
      return { digest, record, effect: 0 };
    });
  }
  async complete(id: string) { this.ctx.storage.sql.exec("UPDATE operations SET effect = 1 WHERE id = ?", id); }
}

export async function managedAction(request: Request, env: Env, kind: "experience" | "conversion"): Promise<Response> {
  const config = env.CFLAG_MANAGED_RUN;
  if (!config) return new Response("Run not configured", { status: 503 });
  let input: { operationId?: string; userId?: string; experienceOperationId?: string };
  try { input = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
  if (!input || typeof input.operationId !== "string" || !input.operationId) return new Response("Invalid operation", { status: 400 });
  if (kind === "conversion" && (typeof input.experienceOperationId !== "string" || !input.experienceOperationId)) return new Response("Invalid conversion", { status: 400 });
  if (kind === "experience" && input.userId !== undefined && typeof input.userId !== "string") return new Response("Invalid identity", { status: 400 });
  const store = env.FIXTURE_OPERATIONS.getByName(`${config.project}/${config.environment}`);
  const digestInput = JSON.stringify([kind, config.runId, kind === "experience" ? input.userId ?? null : input.experienceOperationId]);
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(digestInput))), byte => byte.toString(16).padStart(2, "0")).join("");
  let stored = await store.get(input.operationId);
  if (stored && stored.digest !== digest) return new Response("Operation conflict", { status: 409 });
  if (!stored) {
    let record: RecordData;
    if (kind === "experience") {
      const decision = await evaluate(env.FLAGS, config, env.CFLAG_SUBJECT_SECRET, input.userId);
      if (!decision.enrollment) console.log(JSON.stringify({ event: "evaluation_baseline", runId: config.runId, reason: decision.reason }));
      record = { kind, decision, eventId: eventId(input.operationId, config.runId, "exposure"), occurredAtMs: Date.now() };
    } else {
      const prior = await store.get(input.experienceOperationId!);
      if (!prior?.effect) return new Response("Experience not completed", { status: 409 });
      const experience = JSON.parse(prior.record) as RecordData;
      if (experience.kind !== "experience" || !experience.decision.enrollment || experience.decision.enrollment.runId !== config.runId) return new Response("Experience not enrolled", { status: 409 });
      record = { kind, enrollment: experience.decision.enrollment, metric: config.conversionEvent, eventId: eventId(input.operationId, experience.decision.enrollment.runId, "outcome"), occurredAtMs: Date.now() };
    }
    const reserved = await store.reserve(input.operationId, digest, JSON.stringify(record));
    if (!reserved) return new Response("Operation conflict", { status: 409 });
    stored = reserved;
  }
  const record = JSON.parse(stored.record) as RecordData;
  const fault = env.CFLAG_TEST_FAULTS ? request.headers.get("X-Cflag-Test-Fault") : null;
  try {
    if (record.kind === "conversion") await store.complete(input.operationId);
    let receipt = null;
    if (record.kind === "experience" && record.decision.enrollment) receipt = await exposure(env.CFLAG_CAPTURE, record.decision.enrollment, record.eventId, record.occurredAtMs, fault === "before_commit");
    if (record.kind === "conversion") receipt = await outcome(env.CFLAG_CAPTURE, record.enrollment, record.metric, record.eventId, record.occurredAtMs);
    if (receipt && !receipt.ok) throw new Error("Capture rejected");
    if (receipt && fault === "lost_reply") throw new Error("Injected lost reply");
    if (record.kind === "experience") await store.complete(input.operationId);
    return Response.json({ record, receipt });
  } catch {
    console.log(JSON.stringify({ event: "capture_failure", runId: config.runId, kind }));
    return new Response("Capture failed", { status: 503 });
  }
}
