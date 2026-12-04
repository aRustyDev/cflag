import { DurableObject } from "cloudflare:workers";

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
  action: "request_hold" | "request_reopen";
  evidenceDigest: string;
};

export class RecoveryDecisionAudit extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS recovery_decision_requests (
      request_id TEXT PRIMARY KEY, actor TEXT NOT NULL, scope TEXT NOT NULL,
      generation INTEGER NOT NULL, action TEXT NOT NULL, evidence_digest TEXT NOT NULL,
      recorded_at_ms INTEGER NOT NULL
    )`);
  }

  async record(input: RecoveryDecisionRequest): Promise<"recorded" | "duplicate" | "conflict"> {
    // Validate at the storage boundary as well as the HTTP boundary. This is
    // not authentication: anyone holding this binding remains trusted.
    if (!input || typeof input.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.requestId) ||
        typeof input.actor !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.actor) || input.actor.startsWith("service:") ||
        typeof input.scope !== "string" || !/^[A-Za-z0-9_.:-]{1,128}\/[A-Za-z0-9_.:-]{1,128}$/.test(input.scope) ||
        !Number.isSafeInteger(input.generation) || input.generation < 0 ||
        !["request_hold", "request_reopen"].includes(input.action) || typeof input.evidenceDigest !== "string" || !/^[0-9a-f]{64}$/.test(input.evidenceDigest)) throw new Error("Invalid recovery decision request");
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
}
