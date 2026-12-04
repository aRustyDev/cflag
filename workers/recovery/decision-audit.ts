import { DurableObject } from "cloudflare:workers";
import type { RecoveryAdmissionState } from "./admission";

/**
 * Unconfigured decision-request journal. It records assertions; it does not
 * validate the evidence, authorize a restore, or change the admission barrier.
 * Only a trusted, authenticated control Worker should receive this binding.
 */
export type RecoveryDecisionRequest = {
  requestId: string;
  actor: string;
  scope: string;
  generation: number;
  action: "request_hold" | "request_reopen" | "start_hold";
  evidenceDigest: string;
};

export type RecoveryHoldOutcome =
  | { result: "applied" | "duplicate"; observed: { state: RecoveryAdmissionState; generation: number; active: number } }
  | { result: "stale" | "conflict" };

function validHoldOutcome(value: unknown): value is RecoveryHoldOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if ((v.result === "stale" || v.result === "conflict") && Object.keys(v).join(",") === "result") return true;
  if ((v.result !== "applied" && v.result !== "duplicate") || Object.keys(v).sort().join(",") !== "observed,result" || !v.observed || typeof v.observed !== "object" || Array.isArray(v.observed)) return false;
  const observed = v.observed as Record<string, unknown>;
  return Object.keys(observed).sort().join(",") === "active,generation,state" &&
    Number.isSafeInteger(observed.generation) && (observed.generation as number) >= 0 && Number.isSafeInteger(observed.active) &&
    ((observed.state === "held" && observed.active === 0) || (observed.state === "draining" && (observed.active as number) > 0));
}

export class RecoveryDecisionAudit extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS recovery_decision_requests (
      request_id TEXT PRIMARY KEY, actor TEXT NOT NULL, scope TEXT NOT NULL,
      generation INTEGER NOT NULL, action TEXT NOT NULL, evidence_digest TEXT NOT NULL,
      recorded_at_ms INTEGER NOT NULL
    )`);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_hold_dispatches (request_id TEXT PRIMARY KEY, outcome TEXT)");
  }

  async record(input: RecoveryDecisionRequest): Promise<"recorded" | "duplicate" | "conflict"> {
    // Validate at the storage boundary as well as the HTTP boundary. This is
    // not authentication: anyone holding this binding remains trusted.
    if (!input || typeof input.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.requestId) ||
        typeof input.actor !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.actor) || input.actor.startsWith("service:") ||
        typeof input.scope !== "string" || !/^[A-Za-z0-9_.:-]{1,128}\/[A-Za-z0-9_.:-]{1,128}$/.test(input.scope) ||
        !Number.isSafeInteger(input.generation) || input.generation < 0 ||
        !["request_hold", "request_reopen", "start_hold"].includes(input.action) || typeof input.evidenceDigest !== "string" || !/^[0-9a-f]{64}$/.test(input.evidenceDigest)) throw new Error("Invalid recovery decision request");
    const result = this.ctx.storage.transactionSync(() => {
      const old = this.ctx.storage.sql.exec<{ actor: string; scope: string; generation: number; action: string; evidence_digest: string }>(
        "SELECT actor, scope, generation, action, evidence_digest FROM recovery_decision_requests WHERE request_id = ?", input.requestId,
      ).toArray()[0];
      if (old) return old.actor === input.actor && old.scope === input.scope && old.generation === input.generation && old.action === input.action && old.evidence_digest === input.evidenceDigest ? "duplicate" as const : "conflict" as const;
      this.ctx.storage.sql.exec("INSERT INTO recovery_decision_requests(request_id, actor, scope, generation, action, evidence_digest, recorded_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)", input.requestId, input.actor, input.scope, input.generation, input.action, input.evidenceDigest, Date.now());
      return "recorded" as const;
    });
    await this.ctx.storage.sync();
    return result;
  }

  /** Claim once before calling the coordinator. An interrupted claim stays uncertain. */
  async claimHoldDispatch(requestId: string): Promise<{ status: "claimed" | "pending" } | { status: "completed"; outcome: RecoveryHoldOutcome }> {
    if (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(requestId)) throw new Error("Invalid hold request ID");
    const result = this.ctx.storage.transactionSync(() => {
      const request = this.ctx.storage.sql.exec<{ action: string }>("SELECT action FROM recovery_decision_requests WHERE request_id = ?", requestId).toArray()[0];
      if (request?.action !== "start_hold") throw new Error("Missing hold request");
      const prior = this.ctx.storage.sql.exec<{ outcome: string | null }>("SELECT outcome FROM recovery_hold_dispatches WHERE request_id = ?", requestId).toArray()[0];
      if (prior) {
        if (prior.outcome === null) return { status: "pending" as const };
        const outcome: unknown = JSON.parse(prior.outcome);
        if (!validHoldOutcome(outcome)) throw new Error("Invalid persisted hold outcome");
        return { status: "completed" as const, outcome };
      }
      this.ctx.storage.sql.exec("INSERT INTO recovery_hold_dispatches(request_id, outcome) VALUES (?, NULL)", requestId);
      return { status: "claimed" as const };
    });
    await this.ctx.storage.sync(); return result;
  }

  /** Store the observed result; this does not establish current coordinator state. */
  async completeHoldDispatch(requestId: string, outcome: RecoveryHoldOutcome): Promise<boolean> {
    if (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(requestId) || !validHoldOutcome(outcome)) return false;
    const encoded = JSON.stringify(outcome);
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ outcome: string | null; generation: number }>("SELECT d.outcome, r.generation FROM recovery_hold_dispatches d JOIN recovery_decision_requests r ON r.request_id = d.request_id AND r.action = 'start_hold' WHERE d.request_id = ?", requestId).toArray()[0];
      if (!row) return false;
      if ("observed" in outcome && outcome.observed.generation !== row.generation && outcome.observed.generation !== row.generation + 1) return false;
      if (row.outcome !== null) return row.outcome === encoded;
      this.ctx.storage.sql.exec("UPDATE recovery_hold_dispatches SET outcome = ? WHERE request_id = ? AND outcome IS NULL", encoded, requestId);
      return true;
    });
    await this.ctx.storage.sync(); return result;
  }
}
