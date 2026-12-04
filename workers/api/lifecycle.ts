import type { DraftRun } from "./admin";
import type { LifecycleAction, LifecycleGateReceipt } from "./facts";

type Approval = { approver: string; grant_version: number; executor: string | null; request_key: string | null };
type Intent = { operation_id: string; action: LifecycleAction; expected_revision: number; actor: string; request_key: string; approval_id: string; lease_token: string | null; lease_until: number };

function allowed(run: DraftRun, action: LifecycleAction, revision: number): boolean {
  if (run.publicationState !== "confirmed" || !run.confirmedPolicy || !run.ledgerInitialized) return false;
  const state = run.lifecycle?.state ?? "active";
  if ((run.lifecycle?.revision ?? 1) !== revision || state === "closed" || state === "stopped" || state === "rolled_back") return false;
  if (action === "pause") return state === "active" && Date.now() < run.endsAtMs;
  if (action === "resume") return state === "paused" && Date.now() < run.endsAtMs;
  return action === "stop" || action === "rollback";
}

export class LifecycleControls {
  constructor(private storage: DurableObjectStorage, private hasRole: (actor: string, role: string) => boolean) {}
  static prepare(storage: DurableObjectStorage) {
    storage.sql.exec("CREATE TABLE IF NOT EXISTS control_approvals (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, action TEXT NOT NULL, expected_revision INTEGER NOT NULL, policy_revision INTEGER NOT NULL, policy_digest TEXT NOT NULL, app_id TEXT NOT NULL, approver TEXT NOT NULL, grant_version INTEGER NOT NULL, executor TEXT, request_key TEXT)");
    storage.sql.exec("CREATE TABLE IF NOT EXISTS control_intents (run_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, action TEXT NOT NULL, expected_revision INTEGER NOT NULL, actor TEXT NOT NULL, request_key TEXT NOT NULL, approval_id TEXT NOT NULL, lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0)");
    storage.sql.exec("CREATE TABLE IF NOT EXISTS control_history (operation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, actor TEXT NOT NULL, approval_id TEXT NOT NULL, action TEXT NOT NULL, revision INTEGER NOT NULL, boundary_ms INTEGER NOT NULL, policy_revision INTEGER NOT NULL, policy_digest TEXT NOT NULL, observed_digest TEXT NOT NULL, at_ms INTEGER NOT NULL)");
  }
  async approve(actor: string, runId: string, action: LifecycleAction, revision: number, key: string) {
    const result = this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      if (actor.startsWith("service:") || !this.hasRole(actor, "approver")) return { status: 403 };
      const requestDigest = JSON.stringify({ runId, action, revision });
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'approve-control' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === requestDigest ? { status: 201, approvalId: prior.response } : { status: 409 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404 };
      const run = JSON.parse(row.record) as DraftRun;
      const intent = sql.exec<Intent>("SELECT * FROM control_intents WHERE run_id = ?", runId).toArray()[0];
      const expiredResumeRecovery = intent?.action === "resume" && action === "resume" && intent.expected_revision === revision && run.lifecycle?.state === "paused" && run.lifecycle.revision === revision && Date.now() >= run.endsAtMs;
      if ((!allowed(run, action, revision) && !expiredResumeRecovery) || (intent && (intent.action !== action || intent.expected_revision !== revision))) return { status: 409 };
      const grant = sql.exec<{ version: number }>("SELECT version FROM authority_grants WHERE actor = ?", actor).one();
      const approvalId = crypto.randomUUID();
      sql.exec("INSERT INTO control_approvals(id,run_id,action,expected_revision,policy_revision,policy_digest,app_id,approver,grant_version) VALUES (?,?,?,?,?,?,?,?,?)", approvalId, runId, action, revision, run.revision, run.confirmedPolicy!.digest, run.confirmedPolicy!.appId, actor, grant.version);
      sql.exec("INSERT INTO authority_audit(actor,action,subject,detail,at_ms) VALUES (?, 'approve-control', ?, ?, ?)", actor, runId, approvalId, Date.now());
      sql.exec("INSERT INTO api_idempotency(actor,action,request_key,digest,response) VALUES (?, 'approve-control', ?, ?, ?)", actor, key, requestDigest, approvalId);
      return { status: 201, approvalId };
    });
    await this.storage.sync();
    return result;
  }
  async claim(actor: string, runId: string, action: LifecycleAction, revision: number, approvalId: string, key: string) {
    const result = this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      if (!this.hasRole(actor, "operator")) return { status: 403 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404 };
      const run = JSON.parse(row.record) as DraftRun;
      const approval = sql.exec<Approval>("SELECT approver,grant_version,executor,request_key FROM control_approvals WHERE id = ? AND run_id = ? AND action = ? AND expected_revision = ? AND policy_revision = ? AND policy_digest = ? AND app_id = ?", approvalId, runId, action, revision, run.revision, run.confirmedPolicy?.digest ?? "", run.confirmedPolicy?.appId ?? "").toArray()[0];
      if (!approval || approval.approver === actor || !this.hasRole(approval.approver, "approver")) return { status: 403 };
      const grant = sql.exec<{ version: number }>("SELECT version FROM authority_grants WHERE actor = ?", approval.approver).one();
      if (grant.version !== approval.grant_version || (approval.executor && (approval.executor !== actor || approval.request_key !== key))) return { status: 403 };
      const requestDigest = JSON.stringify({ runId, action, revision, approvalId });
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest,response FROM api_idempotency WHERE actor = ? AND action = 'execute-control' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === requestDigest ? { status: 200, run: JSON.parse(prior.response) as DraftRun } : { status: 409 };
      const existing = sql.exec<Intent>("SELECT * FROM control_intents WHERE run_id = ?", runId).toArray()[0];
      if (existing && (existing.action !== action || existing.expected_revision !== revision)) return { status: 409 };
      if (!existing && !allowed(run, action, revision)) return { status: 409 };
      if (existing && existing.lease_until > Date.now()) return { status: 503 };
      const operationId = existing?.operation_id ?? crypto.randomUUID();
      const token = crypto.randomUUID();
      if (existing) {
        const sameRequest = existing.actor === actor && existing.request_key === key && existing.approval_id === approvalId;
        if (!sameRequest) {
          const oldApproval = sql.exec<Approval>("SELECT approver,grant_version,executor,request_key FROM control_approvals WHERE id = ?", existing.approval_id).one();
          const oldGrant = sql.exec<{ version: number }>("SELECT version FROM authority_grants WHERE actor = ?", oldApproval.approver).toArray()[0];
          if (this.hasRole(existing.actor, "operator") && this.hasRole(oldApproval.approver, "approver") && oldGrant?.version === oldApproval.grant_version) return { status: 409 };
          sql.exec("UPDATE control_approvals SET executor = ?, request_key = ? WHERE id = ?", actor, key, approvalId);
          sql.exec("INSERT INTO authority_audit(actor,action,subject,detail,at_ms) VALUES (?, 'reauthorize-control', ?, ?, ?)", actor, runId, approvalId, Date.now());
        }
        sql.exec("UPDATE control_intents SET actor = ?, request_key = ?, approval_id = ?, lease_token = ?, lease_until = ? WHERE run_id = ?", actor, key, approvalId, token, Date.now() + 30000, runId);
      }
      else {
        sql.exec("INSERT INTO control_intents(run_id,operation_id,action,expected_revision,actor,request_key,approval_id,lease_token,lease_until) VALUES (?,?,?,?,?,?,?,?,?)", runId, operationId, action, revision, actor, key, approvalId, token, Date.now() + 30000);
        sql.exec("UPDATE control_approvals SET executor = ?, request_key = ? WHERE id = ?", actor, key, approvalId);
        sql.exec("INSERT INTO authority_audit(actor,action,subject,detail,at_ms) VALUES (?, 'execute-control', ?, ?, ?)", actor, runId, approvalId, Date.now());
      }
      return { status: 202, run, token, operationId };
    });
    await this.storage.sync();
    return result;
  }
  async release(runId: string, token: string) {
    this.storage.sql.exec("UPDATE control_intents SET lease_token = NULL, lease_until = 0 WHERE run_id = ? AND lease_token = ?", runId, token);
    await this.storage.sync();
  }
  async cancelExpiredResume(runId: string, token: string) {
    const result = this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const intent = sql.exec<Intent>("SELECT * FROM control_intents WHERE run_id = ? AND lease_token = ? AND action = 'resume'", runId, token).toArray()[0];
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!intent || !row) return false;
      const run = JSON.parse(row.record) as DraftRun;
      if (Date.now() < run.endsAtMs || run.lifecycle?.state !== "paused" || run.lifecycle.revision !== intent.expected_revision) return false;
      sql.exec("DELETE FROM control_intents WHERE run_id = ? AND operation_id = ?", runId, intent.operation_id);
      sql.exec("INSERT INTO authority_audit(actor,action,subject,detail,at_ms) VALUES (?, 'expire-resume', ?, ?, ?)", intent.actor, runId, intent.approval_id, Date.now());
      return true;
    });
    await this.storage.sync();
    return result;
  }
  async finish(runId: string, token: string, receipt: LifecycleGateReceipt, observedDigest: string) {
    const result = this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const intent = sql.exec<Intent>("SELECT * FROM control_intents WHERE run_id = ? AND lease_token = ?", runId, token).toArray()[0];
      if (!intent || receipt.action !== intent.action || receipt.revision !== intent.expected_revision + 1) return { status: 503 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).one();
      const run = JSON.parse(row.record) as DraftRun;
      if (!run.confirmedPolicy || (run.lifecycle?.revision ?? 1) !== intent.expected_revision) return { status: 409 };
      run.lifecycle = { state: receipt.state, revision: receipt.revision, boundaryMs: receipt.boundaryMs };
      const response = JSON.stringify(run);
      const requestDigest = JSON.stringify({ runId, action: intent.action, revision: intent.expected_revision, approvalId: intent.approval_id });
      sql.exec("UPDATE runs SET record = ? WHERE id = ?", response, runId);
      sql.exec("INSERT INTO control_history(operation_id,run_id,actor,approval_id,action,revision,boundary_ms,policy_revision,policy_digest,observed_digest,at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)", intent.operation_id, runId, intent.actor, intent.approval_id, intent.action, receipt.revision, receipt.boundaryMs, run.revision, run.confirmedPolicy.digest, observedDigest, Date.now());
      sql.exec("INSERT INTO api_idempotency(actor,action,request_key,digest,response) VALUES (?, 'execute-control', ?, ?, ?)", intent.actor, intent.request_key, requestDigest, response);
      sql.exec("DELETE FROM control_intents WHERE run_id = ?", runId);
      return { status: 200, run };
    });
    await this.storage.sync();
    return result;
  }
}
