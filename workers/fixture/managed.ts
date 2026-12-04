import { DurableObject } from "cloudflare:workers";
import { productionReleaseHeld } from "../../packages/release-hold";
import type { Capture } from "../api";
import { scopeName } from "../names";
import { evaluate, eventId, exposure, outcome, type Decision, type RunConfig } from "../../packages/sdk";
import { emitDiagnostic, type CaptureStatus, type DiagnosticSink, type Scope } from "../../packages/diagnostics";
import { withAdmission } from "../../packages/recovery-admission";
import type { RecoveryAdmission } from "../recovery/admission";

type ExperienceRecord = { kind: "experience"; runId?: string; decision: Decision; eventId: string; occurredAtMs: number; conversionEvent?: string };
type CaptureSkip = "not_enrolled" | "outside_outcome_window" | "delivery_closed" | "rejected";
type ConversionRecord = { kind: "conversion"; runId?: string; enrollment: Decision["enrollment"]; metric: string | null; eventId: string | null; occurredAtMs: number; captureStatus?: CaptureSkip };
type RecordData = ExperienceRecord | ConversionRecord;
const assignedOperation = `CASE WHEN json_valid(record) THEN COALESCE(json_extract(record, '$.runId'), json_extract(record, '$.decision.enrollment.runId'), json_extract(record, '$.enrollment.runId'), CASE WHEN json_valid(json_extract(record, '$.eventId')) THEN json_extract(json_extract(record, '$.eventId'), '$[1]') END) END`;
interface Env { FLAGS: Flagship; CFLAG_CAPTURE: Service<Capture>; FIXTURE_OPERATIONS: DurableObjectNamespace<FixtureOperations>; CFLAG_MANAGED_RUN: RunConfig | null; CFLAG_SUBJECT_SECRET: string; CFLAG_TEST_FAULTS: boolean; CFLAG_CAPTURE_LAG_MS: number }
interface RecoveryTestEnv { CFLAG_TEST_FAULTS: boolean; CFLAG_RECOVERY_TEST_GATE?: boolean; CFLAG_PROJECT: string; CFLAG_ENVIRONMENT: string; RECOVERY_GATE?: DurableObjectNamespace<RecoveryAdmission> }

export class FixtureOperations extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    if (productionReleaseHeld(env as RecoveryTestEnv) || (env as RecoveryTestEnv).CFLAG_RECOVERY_TEST_GATE) return;
    this.#initializeStorage();
  }
  #assertReleaseOpen(): void {
    if (productionReleaseHeld(this.env as RecoveryTestEnv)) throw new Error("Production release hold");
  }
  #initializeStorage(): void {
    const ctx = this.ctx;
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, record TEXT NOT NULL, effect INTEGER NOT NULL DEFAULT 0)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS retired_runs (run_id TEXT PRIMARY KEY)");
  }
  async testInitializeRecoveryFixture(): Promise<boolean> {
    this.#assertReleaseOpen();
    const env = this.env as RecoveryTestEnv;
    if (!env.CFLAG_TEST_FAULTS || !env.CFLAG_RECOVERY_TEST_GATE || env.CFLAG_ENVIRONMENT !== "local" || !env.RECOVERY_GATE) throw new Error("Recovery test unavailable");
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    const result = await withAdmission(gate, "control", async () => {
      this.#initializeStorage();
      await this.ctx.storage.sync();
      return true;
    }, known => known);
    return result.admitted;
  }
  async get(id: string) { this.#assertReleaseOpen(); return this.ctx.storage.sql.exec<{ digest: string; record: string; effect: number }>("SELECT digest, record, effect FROM operations WHERE id = ?", id).toArray()[0] ?? null; }
  async isRetired(runId: string) { this.#assertReleaseOpen(); return this.ctx.storage.sql.exec("SELECT run_id FROM retired_runs WHERE run_id = ?", runId).toArray().length > 0; }
  async reserve(id: string, digest: string, record: string, runId: string, requestedRunId: string | null = null) {
    this.#assertReleaseOpen();
    return this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.sql.exec("SELECT run_id FROM retired_runs WHERE run_id = ?", runId).toArray().length) return null;
      const old = this.ctx.storage.sql.exec<{ digest: string; record: string; effect: number }>("SELECT digest, record, effect FROM operations WHERE id = ?", id).toArray()[0];
      if (old) return old.digest === digest ? old : null;
      // Once any operation history is erased, an unscoped new request could be a
      // delayed retry from that history. Require the caller's original run scope.
      if (requestedRunId === null && this.ctx.storage.sql.exec("SELECT run_id FROM retired_runs LIMIT 1").toArray().length) return null;
      if (requestedRunId !== null && requestedRunId !== runId) return null;
      this.ctx.storage.sql.exec("INSERT INTO operations (id, digest, record) VALUES (?, ?, ?)", id, digest, record);
      return { digest, record, effect: 0 };
    });
  }
  /** A legacy unassigned operation could belong to any run in this scope: hold rather than guess. */
  async retire(runId: string) {
    this.#assertReleaseOpen();
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (sql.exec("SELECT run_id FROM retired_runs WHERE run_id = ?", runId).toArray().length) return true;
      if (sql.exec(`SELECT id FROM operations WHERE (${assignedOperation}) IS NULL LIMIT 1`).toArray().length) return false;
      sql.exec("INSERT INTO retired_runs(run_id) VALUES (?)", runId);
      sql.exec(`DELETE FROM operations WHERE (${assignedOperation}) = ?`, runId);
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }
  async testRetirementEvidence(runId: string): Promise<boolean> {
    this.#assertReleaseOpen();
    const env = this.env as RecoveryTestEnv;
    if (!env.CFLAG_TEST_FAULTS || !env.CFLAG_RECOVERY_TEST_GATE || env.CFLAG_ENVIRONMENT !== "local") throw new Error("Recovery test unavailable");
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      return sql.exec("SELECT run_id FROM retired_runs WHERE run_id = ?", runId).toArray().length === 1 &&
        sql.exec(`SELECT id FROM operations WHERE (${assignedOperation}) IS NULL OR (${assignedOperation}) = ? LIMIT 1`, runId).toArray().length === 0;
    });
  }
  async complete(id: string) { this.#assertReleaseOpen(); this.ctx.storage.sql.exec("UPDATE operations SET effect = 1 WHERE id = ? AND effect = 0", id); }
  async skipCapture(id: string, status: CaptureSkip) {
    this.#assertReleaseOpen();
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

function recordRunId(record: RecordData): string | null {
  if (record.runId) return record.runId;
  const enrollment = record.kind === "experience" ? record.decision.enrollment : record.enrollment;
  if (enrollment?.runId) return enrollment.runId;
  if (!record.eventId) return null;
  try {
    const parts: unknown = JSON.parse(record.eventId);
    return Array.isArray(parts) && typeof parts[1] === "string" && parts[1] ? parts[1] : null;
  } catch { return null; }
}

export async function managedAction(request: Request, env: Env, kind: "experience" | "conversion"): Promise<Response> {
  const config = env.CFLAG_MANAGED_RUN;
  if (!config) return new Response("Run not configured", { status: 503 });
  const correlationId = crypto.randomUUID();
  const sink: DiagnosticSink | undefined = env.CFLAG_TEST_FAULTS && request.headers.get("X-Cflag-Test-Telemetry") === "fail" ? () => { throw new Error("Injected diagnostic sink failure"); } : undefined;
  let scope: Scope = { project: config.project, environment: config.environment, runId: config.runId, policyRevision: config.policyRevision };
  let input: { operationId?: string; userId?: string; experienceOperationId?: string; runId?: string };
  try { input = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
  if (!input || typeof input.operationId !== "string" || !input.operationId) return new Response("Invalid operation", { status: 400 });
  if (input.runId !== undefined && (typeof input.runId !== "string" || !input.runId || input.runId.length > 256)) return new Response("Invalid run scope", { status: 400 });
  if (kind === "conversion" && (typeof input.experienceOperationId !== "string" || !input.experienceOperationId)) return new Response("Invalid conversion", { status: 400 });
  if (kind === "experience" && input.userId !== undefined && typeof input.userId !== "string") return new Response("Invalid identity", { status: 400 });
  const store = env.FIXTURE_OPERATIONS.getByName(scopeName(config.project, config.environment));
  if (await store.isRetired(config.runId)) return new Response("Run retired", { status: 410 });
  const requestInput = kind === "experience" ? input.userId ?? null : input.experienceOperationId!;
  const digest = await operationDigest([kind, requestInput]);
  let stored = await store.get(input.operationId);
  if (stored && stored.digest !== digest && !await matchesLegacyDigest(stored, kind, requestInput)) return new Response("Operation conflict", { status: 409 });
  if (!stored) {
    let record: RecordData;
    if (kind === "experience") {
      const decision = await evaluate(env.FLAGS, config, env.CFLAG_SUBJECT_SECRET, input.userId, evidence => {
        emitDiagnostic({ event: "evaluation_diagnostic", scope, correlationId, ...evidence }, sink);
      });
      record = { kind, runId: config.runId, decision, conversionEvent: config.conversionEvent, eventId: eventId(input.operationId, config.runId, "exposure"), occurredAtMs: Date.now() };
    } else {
      const prior = await store.get(input.experienceOperationId!);
      if (!prior?.effect) return new Response("Experience not completed", { status: 409 });
      const experience = JSON.parse(prior.record) as RecordData;
      if (experience.kind !== "experience") return new Response("Invalid experience", { status: 409 });
      const priorRunId = experience.runId ?? (JSON.parse(experience.eventId) as [string, string])[1];
      if (!priorRunId || await store.isRetired(priorRunId)) return new Response("Run retired", { status: 410 });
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
      record = { kind, runId: priorRunId, enrollment, metric, occurredAtMs,
        eventId: enrollment ? eventId(input.operationId, enrollment.runId, "outcome") : null,
        ...(!enrollment ? { captureStatus: "not_enrolled" as const } : !metric ? { captureStatus: "rejected" as const } : {}),
      };
    }
    const reserved = await store.reserve(input.operationId, digest, JSON.stringify(record), record.runId ?? config.runId, input.runId ?? null);
    if (!reserved) return new Response("Operation conflict", { status: 409 });
    stored = reserved;
  }
  const record = JSON.parse(stored.record) as RecordData;
  if (input.runId !== undefined && recordRunId(record) !== input.runId) return new Response("Operation conflict", { status: 409 });
  const enrollment = record.kind === "experience" ? record.decision.enrollment : record.enrollment;
  if (enrollment) scope = { ...scope, runId: enrollment.runId, policyRevision: enrollment.policyRevision };
  const fault = env.CFLAG_TEST_FAULTS ? request.headers.get("X-Cflag-Test-Fault") : null;
  let captureStartedAt = 0;
  let captureStatus: CaptureStatus = "unavailable";
  try {
    let receipt = null;
    if (record.kind === "conversion") {
      if (!stored.effect) await store.complete(input.operationId);
      if (record.captureStatus) return Response.json({ record, receipt });
      if (!record.enrollment || !record.metric || !record.eventId) throw new Error("Missing outcome context");
      captureStartedAt = Date.now();
      receipt = await outcome(env.CFLAG_CAPTURE, record.enrollment, record.metric, record.eventId, record.occurredAtMs);
      if (!receipt.ok) {
        captureStatus = receipt.reason ?? receipt.error;
        const status = receipt.reason === "enrollment_held" ? "rejected" : receipt.reason ?? "rejected";
        const skipped = await store.skipCapture(input.operationId, status);
        emitDiagnostic({ event: "outcome_skipped", scope, correlationId, kind, status: captureStatus, durationMs: Date.now() - captureStartedAt }, sink);
        return Response.json({ record: skipped, receipt: null });
      }
    } else if (record.decision.enrollment) {
      captureStartedAt = Date.now();
      receipt = await exposure(env.CFLAG_CAPTURE, record.decision.enrollment, record.eventId, record.occurredAtMs, fault === "before_commit");
      if (!receipt.ok) { captureStatus = receipt.reason ?? receipt.error; throw new Error("Capture rejected"); }
    }
    if (receipt) {
      const durationMs = Date.now() - captureStartedAt;
      emitDiagnostic({ event: "capture_completed", scope, correlationId, kind, status: "ok", durationMs }, sink);
      if (durationMs > env.CFLAG_CAPTURE_LAG_MS) emitDiagnostic({ event: "capture_lag", scope, correlationId, kind, status: "ok", durationMs }, sink);
    }
    if (receipt && fault === "lost_reply") throw new Error("Injected lost reply");
    if (record.kind === "experience" && !stored.effect) await store.complete(input.operationId);
    return Response.json({ record, receipt });
  } catch {
    emitDiagnostic({ event: captureStatus === "enrollment_held" ? "capture_held" : "capture_failure", scope, correlationId, kind, status: captureStatus, ...(captureStartedAt ? { durationMs: Date.now() - captureStartedAt } : {}) }, sink);
    return new Response("Capture failed", { status: 503 });
  }
}
