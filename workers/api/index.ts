import { Jobs } from "./jobs";
import type { BinaryAggregateV1 } from "./facts";
import { handleAdmin, type AdminEnv, type DraftRun } from "./admin";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { catalogName, factsName, scopedCatalogName, scopedFactsName, scopeName } from "../names";
import { captureEventReference, withAdmission } from "../../packages/recovery-admission";
import type { RecoveryAdmission } from "../recovery/admission";
import type { ReportRunner, AggregateResult } from "../report";
import { ExperimentFacts, fixtureRuns, hashFacts, normalizeFacts } from "./facts";
import type { CaptureResult, LifecycleAction, RunContract } from "./facts";
import type { LifecycleGateReceipt } from "./facts";
import { LifecycleControls } from "./lifecycle";
import { emitDiagnostic } from "../../packages/diagnostics";
import { Retention } from "./retention";
import { readCatalogInventory } from "./recovery-inventory";
import { productionReleaseHeld } from "../../packages/release-hold";
export { ExperimentFacts } from "./facts";

type Reservation = { ok: true; record: string; completed: boolean } | { ok: false };
type StoredOperation = { record: string; completed: number };

export function factContract(run: DraftRun): RunContract {
  return { runId: run.runId, project: run.project, environment: run.environment,
    policyRevision: run.revision, startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs,
    conversionEvent: run.conversionEvent, attributionMs: run.attributionMs, deliveryGraceMs: run.deliveryGraceMs };
}

interface Env extends AdminEnv {
  CFLAG_CAPTURE_LAG_MS: number;
  CFLAG_TEST_FAULTS: boolean;
  CATALOG: DurableObjectNamespace<ExperimentCatalog>;
  FACTS: DurableObjectNamespace<ExperimentFacts>;
  REPORT_RUNNER: Service<ReportRunner>;
  CFLAG_POC_FIXTURES: boolean;
  CFLAG_PRODUCERS: string[];
  CFLAG_BENCHMARK_RUN_ID: string;
  CFLAG_RECOVERY_TEST_GATE?: boolean;
  CFLAG_PRODUCTION_RELEASE_HOLD?: boolean;
  RECOVERY_GATE?: DurableObjectNamespace<RecoveryAdmission>;
}

class SmokeStore extends DurableObject {
  async writeMarker(marker: string): Promise<void> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO topology_smoke (id, marker) VALUES (1, ?)", marker);
  }

  async readMarker(): Promise<string | null> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    return this.ctx.storage.sql.exec<{ marker: string }>("SELECT marker FROM topology_smoke WHERE id = 1").toArray()[0]?.marker ?? null;
  }
}

export class ExperimentCatalog extends SmokeStore {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // The test recovery profile must not mutate storage merely by waking an
    // object. It initializes explicitly under an admission lease instead.
    if (productionReleaseHeld(env as Env) || (env as Env).CFLAG_RECOVERY_TEST_GATE) return;
    if (this.initializeStorage()) {
      ctx.blockConcurrencyWhile(async () => {
        if (await ctx.storage.getAlarm() === null) await ctx.storage.setAlarm(Date.now());
      });
    }
  }

  private initializeStorage(): boolean {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const ctx = this.ctx;
    const env = this.env;
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS topology_smoke (id INTEGER PRIMARY KEY, marker TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, flag_key TEXT NOT NULL UNIQUE, record TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS api_idempotency (actor TEXT NOT NULL, action TEXT NOT NULL, request_key TEXT NOT NULL, digest TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(actor, action, request_key))");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS publish_intents (run_id TEXT PRIMARY KEY, definition TEXT NOT NULL, digest TEXT NOT NULL, app_id TEXT NOT NULL, lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0, failure TEXT)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, actor TEXT NOT NULL, request_key TEXT NOT NULL, revision INTEGER NOT NULL, action TEXT NOT NULL, at_ms INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS publish_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, actor TEXT NOT NULL, request_key TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, at_ms INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_jobs (id TEXT PRIMARY KEY, dedupe_key TEXT UNIQUE, record TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_snapshots (id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, record TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_latest (run_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_migrations (name TEXT PRIMARY KEY)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_migration_progress (name TEXT PRIMARY KEY, last_id TEXT NOT NULL)");
    const migrationPending = new Jobs(ctx.storage).prepareMigration();
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS authority_meta (id INTEGER PRIMARY KEY CHECK(id = 1))");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS authority_grants (actor TEXT PRIMARY KEY, roles TEXT NOT NULL, version INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS authority_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL, detail TEXT NOT NULL, at_ms INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS publish_approvals (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, app_id TEXT NOT NULL, approver TEXT NOT NULL, grant_version INTEGER NOT NULL, executor TEXT, request_key TEXT)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS lifecycle_approvals (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, expected_revision INTEGER NOT NULL, policy_revision INTEGER NOT NULL, policy_digest TEXT NOT NULL, app_id TEXT NOT NULL, approver TEXT NOT NULL, grant_version INTEGER NOT NULL, executor TEXT, request_key TEXT)");
    LifecycleControls.prepare(ctx.storage);
    Retention.prepare(ctx.storage);
    const authorityEnv = env as Env;
    if (authorityEnv.CFLAG_AUTHORITY_ENABLED && authorityEnv.CFLAG_AUTHORITY_BOOTSTRAP && !authorityEnv.CFLAG_AUTHORITY_BOOTSTRAP.startsWith("service:")) {
      ctx.storage.transactionSync(() => {
        if (ctx.storage.sql.exec("SELECT id FROM authority_meta WHERE id = 1").toArray().length) return;
        ctx.storage.sql.exec("INSERT INTO authority_meta(id) VALUES (1)");
        ctx.storage.sql.exec("INSERT INTO authority_grants(actor, roles, version) VALUES (?, ?, 1)", authorityEnv.CFLAG_AUTHORITY_BOOTSTRAP, JSON.stringify(["admin"]));
        ctx.storage.sql.exec("INSERT INTO authority_audit(actor, action, subject, detail, at_ms) VALUES (?, 'bootstrap', ?, ?, ?)", authorityEnv.CFLAG_AUTHORITY_BOOTSTRAP, authorityEnv.CFLAG_AUTHORITY_BOOTSTRAP, JSON.stringify(["admin"]), Date.now());
      });
    }
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS fixture_operations (operation_id TEXT PRIMARY KEY, input_digest TEXT NOT NULL, record TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0)");
    return migrationPending;
  }

  async testInitializeRecoveryCatalog(): Promise<boolean> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const env = this.env as Env;
    if (!env.CFLAG_TEST_FAULTS || !env.CFLAG_RECOVERY_TEST_GATE || env.CFLAG_ENVIRONMENT !== "local" || !env.RECOVERY_GATE) throw new Error("Recovery test unavailable");
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    const result = await withAdmission(gate, "control", async lease => {
      if (this.initializeStorage()) {
        if (await gate.testRecordCatalogAlarmIntent(lease.id) === null) throw new Error("Recovery alarm intent unavailable");
        if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now());
      }
      await this.ctx.storage.sync();
      return true;
    }, known => known, { type: "catalog-alarm" });
    return result.admitted;
  }
  async testRecoveryInventory(generation: number) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const env = this.env as Env;
    if (!env.CFLAG_TEST_FAULTS || !env.CFLAG_RECOVERY_TEST_GATE || env.CFLAG_ENVIRONMENT !== "local" || !env.RECOVERY_GATE) throw new Error("Recovery test unavailable");
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    const status = await gate.status();
    if (status.state !== "held" || status.active !== 0 || status.generation !== generation) return null;
    const inventory = readCatalogInventory(this.ctx.storage, env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT);
    const after = await gate.status();
    return after.state === "held" && after.active === 0 && after.generation === generation ? inventory : null;
  }
  async testRetirementEvidence(runId: string): Promise<boolean> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const env = this.env as Env;
    if (!env.CFLAG_TEST_FAULTS || !env.CFLAG_RECOVERY_TEST_GATE || env.CFLAG_ENVIRONMENT !== "local") throw new Error("Recovery test unavailable");
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      return sql.exec("SELECT run_id FROM retention_tombstones WHERE run_id = ?", runId).toArray().length === 1 &&
        sql.exec("SELECT id FROM runs WHERE id = ?", runId).toArray().length === 0 &&
        sql.exec("SELECT run_id FROM retention_intents WHERE run_id = ?", runId).toArray().length === 0;
    });
  }
  private hasRole(actor: string, role: string): boolean {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    if (!(this.env as Env).CFLAG_AUTHORITY_ENABLED) return true;
    const grant = this.ctx.storage.sql.exec<{ roles: string }>("SELECT roles FROM authority_grants WHERE actor = ?", actor).toArray()[0];
    if (!grant) return false;
    const roles = JSON.parse(grant.roles) as string[];
    return role === "read" ? roles.length > 0 : roles.includes(role);
  }

  async authorized(actor: string, role: string): Promise<boolean> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return this.hasRole(actor, role); }

  private retention() { if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return new Retention(this.ctx.storage, (actor, role) => this.hasRole(actor, role)); }
  async retentionStatus(actor: string, runId: string) { if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return this.retention().status(actor, runId); }
  async verifyRetention(actor: string, runId: string, snapshotId: string) { if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); const result = this.retention().verify(actor, runId, snapshotId); await this.ctx.storage.sync(); return result; }
  async beginRetention(actor: string, runId: string, attested: boolean) { if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); const result = this.retention().begin(actor, runId, attested); await this.ctx.storage.sync(); return result; }
  async finishRetention(actor: string, runId: string) { if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); const result = this.retention().finish(actor, runId); await this.ctx.storage.sync(); return result; }
  private controls() { if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return new LifecycleControls(this.ctx.storage, (actor, role) => this.hasRole(actor, role)); }
  async approveControl(actor: string, runId: string, action: LifecycleAction, revision: number, key: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return this.controls().approve(actor, runId, action, revision, key); }
  async claimControl(actor: string, runId: string, action: LifecycleAction, revision: number, approvalId: string, key: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return this.controls().claim(actor, runId, action, revision, approvalId, key); }
  async releaseControl(runId: string, token: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return this.controls().release(runId, token); }
  async cancelExpiredResume(runId: string, token: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return this.controls().cancelExpiredResume(runId, token); }
  async finishControl(runId: string, token: string, receipt: LifecycleGateReceipt, observedDigest: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return this.controls().finish(runId, token, receipt, observedDigest); }

  async setGrant(actor: string, subject: string, roles: string[], key: string): Promise<number> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const result = this.ctx.storage.transactionSync(() => {
      if (!this.hasRole(actor, "admin")) return 403;
      const sql = this.ctx.storage.sql;
      const requestDigest = JSON.stringify({ subject, roles: [...roles].sort() });
      const prior = sql.exec<{ digest: string }>("SELECT digest FROM api_idempotency WHERE actor = ? AND action = 'set-grant' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === requestDigest ? 200 : 409;
      const current = sql.exec<{ roles: string }>("SELECT roles FROM authority_grants WHERE actor = ?", subject).toArray()[0];
      if (current && JSON.parse(current.roles).includes("admin") && !roles.includes("admin")) {
        const admins = sql.exec<{ roles: string }>("SELECT roles FROM authority_grants").toArray().filter(row => JSON.parse(row.roles).includes("admin"));
        if (admins.length === 1) return 403;
      }
      sql.exec("INSERT INTO authority_grants(actor, roles, version) VALUES (?, ?, 1) ON CONFLICT(actor) DO UPDATE SET roles = excluded.roles, version = authority_grants.version + 1", subject, JSON.stringify(roles));
      sql.exec("INSERT INTO authority_audit(actor, action, subject, detail, at_ms) VALUES (?, 'grant', ?, ?, ?)", actor, subject, JSON.stringify(roles), Date.now());
      sql.exec("INSERT INTO api_idempotency(actor, action, request_key, digest, response) VALUES (?, 'set-grant', ?, ?, 'ok')", actor, key, requestDigest);
      return 200;
    });
    await this.ctx.storage.sync();
    return result;
  }

  async approvePublish(actor: string, runId: string, revision: number, digest: string, appId: string, key: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (actor.startsWith("service:") || !this.hasRole(actor, "approver")) return { status: 403 };
      const requestDigest = JSON.stringify({ runId, revision, digest, appId });
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'approve-publish' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === requestDigest ? { status: 201, approvalId: prior.response } : { status: 409 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404 };
      const run = JSON.parse(row.record) as DraftRun;
      if (run.revision !== revision || run.publicationState !== "draft") return { status: 409 };
      const grant = sql.exec<{ version: number }>("SELECT version FROM authority_grants WHERE actor = ?", actor).one();
      const approvalId = crypto.randomUUID();
      sql.exec("INSERT INTO publish_approvals(id, run_id, revision, digest, app_id, approver, grant_version) VALUES (?, ?, ?, ?, ?, ?, ?)", approvalId, runId, revision, digest, appId, actor, grant.version);
      sql.exec("INSERT INTO authority_audit(actor, action, subject, detail, at_ms) VALUES (?, 'approve-publish', ?, ?, ?)", actor, runId, approvalId, Date.now());
      sql.exec("INSERT INTO api_idempotency(actor, action, request_key, digest, response) VALUES (?, 'approve-publish', ?, ?, ?)", actor, key, requestDigest, approvalId);
      return { status: 201, approvalId };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async approveClose(actor: string, runId: string, expectedRevision: number, key: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (actor.startsWith("service:") || !this.hasRole(actor, "approver")) return { status: 403 };
      const requestDigest = JSON.stringify({ runId, expectedRevision });
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'approve-close' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === requestDigest ? { status: 201, approvalId: prior.response } : { status: 409 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404 };
      const run = JSON.parse(row.record) as DraftRun;
      if (run.publicationState !== "confirmed" || !run.confirmedPolicy || (run.lifecycle && run.lifecycle.state !== "active" && run.lifecycle.state !== "paused") || expectedRevision !== (run.lifecycle?.revision ?? 1) || Date.now() < run.endsAtMs || sql.exec("SELECT run_id FROM control_intents WHERE run_id = ?", runId).toArray().length) return { status: 409 };
      const grant = sql.exec<{ version: number }>("SELECT version FROM authority_grants WHERE actor = ?", actor).one();
      const approvalId = crypto.randomUUID();
      sql.exec("INSERT INTO lifecycle_approvals(id, run_id, expected_revision, policy_revision, policy_digest, app_id, approver, grant_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", approvalId, runId, expectedRevision, run.revision, run.confirmedPolicy.digest, run.confirmedPolicy.appId, actor, grant.version);
      sql.exec("INSERT INTO authority_audit(actor, action, subject, detail, at_ms) VALUES (?, 'approve-close', ?, ?, ?)", actor, runId, approvalId, Date.now());
      sql.exec("INSERT INTO api_idempotency(actor, action, request_key, digest, response) VALUES (?, 'approve-close', ?, ?, ?)", actor, key, requestDigest, approvalId);
      return { status: 201, approvalId };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async closeEnrollment(actor: string, runId: string, expectedRevision: number, approvalId: string, key: string): Promise<{ status: number; run?: DraftRun }> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (!this.hasRole(actor, "operator")) return { status: 403 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404 };
      const run = JSON.parse(row.record) as DraftRun;
      const approval = sql.exec<{ approver: string; grant_version: number; executor: string | null; request_key: string | null }>(
        "SELECT approver, grant_version, executor, request_key FROM lifecycle_approvals WHERE id = ? AND run_id = ? AND expected_revision = ? AND policy_revision = ? AND policy_digest = ? AND app_id = ?",
        approvalId, runId, expectedRevision, run.revision, run.confirmedPolicy?.digest ?? "", run.confirmedPolicy?.appId ?? ""
      ).toArray()[0];
      if (!approval || approval.approver === actor || !this.hasRole(approval.approver, "approver")) return { status: 403 };
      const grant = sql.exec<{ version: number }>("SELECT version FROM authority_grants WHERE actor = ?", approval.approver).one();
      if (grant.version !== approval.grant_version || (approval.executor && (approval.executor !== actor || approval.request_key !== key))) return { status: 403 };
      const requestDigest = JSON.stringify({ runId, expectedRevision, approvalId });
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'close-enrollment' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === requestDigest ? { status: 200, run: JSON.parse(prior.response) as DraftRun } : { status: 409 };
      if (run.publicationState !== "confirmed" || !run.confirmedPolicy || (run.lifecycle && run.lifecycle.state !== "active" && run.lifecycle.state !== "paused") || expectedRevision !== (run.lifecycle?.revision ?? 1) || Date.now() < run.endsAtMs || sql.exec("SELECT run_id FROM control_intents WHERE run_id = ?", runId).toArray().length) return { status: 409 };
      const now = Date.now();
      run.lifecycle = { state: "closed", revision: expectedRevision + 1, closedAtMs: now };
      const response = JSON.stringify(run);
      sql.exec("UPDATE runs SET record = ? WHERE id = ?", response, runId);
      sql.exec("UPDATE lifecycle_approvals SET executor = ?, request_key = ? WHERE id = ?", actor, key, approvalId);
      sql.exec("INSERT INTO authority_audit(actor, action, subject, detail, at_ms) VALUES (?, 'execute-close', ?, ?, ?)", actor, runId, approvalId, now);
      sql.exec("INSERT INTO api_idempotency(actor, action, request_key, digest, response) VALUES (?, 'close-enrollment', ?, ?, ?)", actor, key, requestDigest, response);
      return { status: 200, run };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async submitReport(runId: string, actor: string, key: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); if (!this.hasRole(actor, "operator")) return { status: 403, job: null }; const result = new Jobs(this.ctx.storage).submit(runId, actor, key); await this.ctx.storage.sync(); return result; }
  async publicationAudit(actor: string, runId: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    if (!this.hasRole(actor, "admin")) return { status: 403 };
    const sql = this.ctx.storage.sql;
    if (!sql.exec("SELECT id FROM runs WHERE id = ?", runId).toArray().length) return { status: 404 };
    const approvals = sql.exec<{ id: string; approver: string; grant_version: number; executor: string | null; request_key: string | null; revision: number }>(
      "SELECT id, approver, grant_version, executor, request_key, revision FROM publish_approvals WHERE run_id = ? ORDER BY rowid", runId
    ).toArray();
    const lifecycleApprovals = sql.exec<{ id: string; approver: string; grant_version: number; executor: string | null; request_key: string | null; expected_revision: number; policy_revision: number; policy_digest: string; app_id: string }>(
      "SELECT id, approver, grant_version, executor, request_key, expected_revision, policy_revision, policy_digest, app_id FROM lifecycle_approvals WHERE run_id = ? ORDER BY rowid", runId
    ).toArray();
    const controlApprovals = sql.exec("SELECT id, action, expected_revision, policy_revision, policy_digest, app_id, approver, grant_version, executor, request_key FROM control_approvals WHERE run_id = ? ORDER BY rowid", runId).toArray();
    const actions = sql.exec<{ actor: string; action: string; detail: string; at_ms: number }>(
      "SELECT actor, action, detail, at_ms FROM authority_audit WHERE subject = ? ORDER BY id", runId
    ).toArray();
    const controls = sql.exec("SELECT operation_id,actor,approval_id,action,revision,boundary_ms,policy_revision,policy_digest,observed_digest,at_ms FROM control_history WHERE run_id = ? ORDER BY revision", runId).toArray();
    const publication = sql.exec<{ actor: string; request_key: string; revision: number; state: string; at_ms: number }>(
      "SELECT actor, request_key, revision, state, at_ms FROM publish_audit WHERE run_id = ? ORDER BY id", runId
    ).toArray();
    return { status: 200, approvals, lifecycleApprovals, controlApprovals, controls, actions, publication };
  }
  async reportJob(id: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return new Jobs(this.ctx.storage).get(id); }
  async latestReport(runId: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const jobs = new Jobs(this.ctx.storage);
    return jobs.migrationPending()
      ? { migrating: true as const }
      : { migrating: false as const, snapshot: jobs.latest(runId) };
  }
  async alarm() {
    const env = this.env as Env;
    if (productionReleaseHeld(env)) {
      // During an alarm, getAlarm returns a time only if another alarm was
      // scheduled after this handler began. Preserve that newer schedule.
      // Rearming is not a coordinated recovery hold or durable reconciliation.
      if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 60_000);
      return;
    }
    if (!env.CFLAG_RECOVERY_TEST_GATE) {
      if (new Jobs(this.ctx.storage).migrateLegacyBatch()) await this.ctx.storage.setAlarm(Date.now() + 100);
      return;
    }
    // A recovery freeze prevents newly entered or queued handlers from crossing
    // the remote-completion window. Preserve a durable local rearm obligation.
    // This state is in the catalog and can itself be rolled back by PITR.
    const frozen = this.ctx.storage.transactionSync(() => {
      if (!this.ctx.storage.kv.get("cflag/recovery/alarm-frozen")) return false;
      this.ctx.storage.kv.put("cflag/recovery/alarm-frozen-fired", true);
      return true;
    });
    if (frozen) { await this.ctx.storage.sync(); return; }
    if (!env.RECOVERY_GATE) throw new Error("Recovery admission unavailable");
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    // Test profile only: record entry before the cross-object admission call.
    // The marker remains on any uncertain outcome and is not independent of
    // a restore of this object. It is not a production quiescence proof.
    const entry = `cflag/recovery/alarm-entry/${crypto.randomUUID()}`;
    this.ctx.storage.kv.put(entry, Date.now());
    await this.ctx.storage.sync();
    if (env.CFLAG_TEST_FAULTS === true && env.CFLAG_ENVIRONMENT === "local" && this.ctx.storage.kv.get("cflag/recovery/alarm-test-fail-before-admission") === true) {
      this.ctx.storage.kv.delete("cflag/recovery/alarm-test-fail-before-admission");
      await this.ctx.storage.sync();
      throw new Error("Injected failure after alarm entry");
    }
    const lease = await gate.beginCatalogAlarm();
    if (!lease) {
      this.ctx.storage.kv.delete(entry);
      await this.ctx.storage.sync();
      return;
    }
    const more = new Jobs(this.ctx.storage).migrateLegacyBatch();
    if (more) {
      if (await gate.testRecordCatalogAlarmIntent(lease.id) === null) throw new Error("Recovery alarm intent unavailable");
      await this.ctx.storage.setAlarm(Date.now() + 100);
    }
    await this.ctx.storage.sync();
    // An already-queued older alarm can run after a newer schedule intent was
    // recorded. Keep the marker until explicit held reconciliation.
    if (!await gate.finish(lease.id)) throw new Error("Recovery alarm lease was not released");
    this.ctx.storage.kv.delete(entry);
    await this.ctx.storage.sync();
  }

  private testAlarmEntered(): boolean {
    return !this.ctx.storage.kv.list({ prefix: "cflag/recovery/alarm-entry/", limit: 1 })[Symbol.iterator]().next().done;
  }

  async testRecoveryMigration(action: string, value: number): Promise<boolean> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const env = this.env as Env;
    if (!env.CFLAG_TEST_FAULTS || !env.CFLAG_RECOVERY_TEST_GATE || env.CFLAG_ENVIRONMENT !== "local" || !env.RECOVERY_GATE) throw new Error("Recovery test unavailable");
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    if (action === "alarm-entry-present") return this.testAlarmEntered();
    if (action === "alarm-frozen") return this.ctx.storage.kv.get("cflag/recovery/alarm-frozen") === true;
    if (action === "alarm-frozen-fired") return this.ctx.storage.kv.get("cflag/recovery/alarm-frozen-fired") === true;
    if (action === "fire-frozen-alarm") { await this.alarm(); return true; }
    if (action === "thaw") {
      // No reopening decision is made here. A caller must already have opened
      // the test gate; acquire a lease before restoring alarm delivery.
      if (this.ctx.storage.kv.get("cflag/recovery/alarm-frozen") !== true) return false;
      const result = await withAdmission(gate, "control", async lease => {
        // Always schedule a new alarm: a frozen callback may have been consumed
        // or a previous schedule may have failed. Intent precedes scheduling.
        if (await gate.testRecordCatalogAlarmIntent(lease.id) === null) throw new Error("Recovery alarm intent unavailable");
        const thawed = await this.ctx.storage.transaction(async () => {
          // Two callers can both have acquired leases before either reaches
          // this transaction. Only the first may remove the freeze/rearm.
          if (this.ctx.storage.kv.get("cflag/recovery/alarm-frozen") !== true) return false;
          const target = Date.now() + 100;
          const current = await this.ctx.storage.getAlarm();
          if (current === null || current > target) await this.ctx.storage.setAlarm(target);
          this.ctx.storage.kv.delete("cflag/recovery/alarm-frozen");
          this.ctx.storage.kv.delete("cflag/recovery/alarm-frozen-fired");
          return true;
        });
        await this.ctx.storage.sync();
        return thawed;
      }, () => true, { type: "catalog-alarm" });
      return result.admitted && result.value;
    }
    if (action === "arm" || action === "arm-fail-before" || action === "arm-fail-after" || action === "arm-fail-on-entry") {
      if (!Number.isSafeInteger(value) || value < 100 || value > 60000) return false;
      const result = await withAdmission(gate, "control", async lease => {
        if (await gate.testRecordCatalogAlarmIntent(lease.id) === null) throw new Error("Recovery alarm intent unavailable");
        if (action === "arm-fail-before") throw new Error("Injected failure before alarm scheduling");
        if (action === "arm-fail-on-entry") this.ctx.storage.kv.put("cflag/recovery/alarm-test-fail-before-admission", true);
        await this.ctx.storage.setAlarm(Date.now() + value);
        if (action === "arm-fail-after") throw new Error("Injected failure after alarm scheduling");
        return true;
      }, known => known, { type: "catalog-alarm" });
      return result.admitted;
    }
    if (action === "resume" || action === "resume-fail-after-batch" || action === "resume-fail-after-release" || action === "resume-delay-completion") {
      // Deleting an alarm does not cancel an already-running handler. An
      // observed entry prevents recovery; after claiming recovery, atomically
      // recheck entries and freeze future handlers before any further await.
      if (this.testAlarmEntered()) return false;
      const recovery = await gate.beginCatalogRecovery(value);
      if (!recovery) return false;
      const frozen = this.ctx.storage.transactionSync(() => {
        if (this.testAlarmEntered()) return false;
        this.ctx.storage.kv.put("cflag/recovery/alarm-frozen", true);
        return true;
      });
      if (!frozen) return false;
      await this.ctx.storage.sync();
      await this.ctx.storage.deleteAlarm();
      if (this.testAlarmEntered()) return false;
      // Bound each local test recovery request to one transactional batch. If
      // more work remains, retain the deferred revision while dropping the
      // recovery lease so another held request can continue from persisted progress.
      const more = new Jobs(this.ctx.storage).migrateLegacyBatch();
      await this.ctx.storage.sync();
      if (this.testAlarmEntered()) return false;
      if (action === "resume-fail-after-batch") throw new Error("Injected failure after migration batch");
      if (more) {
        if (!await gate.finish(recovery.id)) throw new Error("Recovery alarm lease was not released");
        if (action === "resume-fail-after-release") throw new Error("Injected lost response after partial recovery release");
        return false;
      }
      if (action === "resume-delay-completion") await new Promise(resolve => setTimeout(resolve, 2500));
      return gate.completeCatalogRecovery(recovery.id, recovery.revision);
    }
    return false;
  }
  async enqueueReports(time: number) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); new Jobs(this.ctx.storage).enqueueCron(time); await this.ctx.storage.sync(); }
  async eligibleReports(limit: number) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); return new Jobs(this.ctx.storage).eligible(limit); }
  async claimReport(id: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); const job = new Jobs(this.ctx.storage).claim(id); await this.ctx.storage.sync(); return job; }
  async updateReport(id: string, token: string, action: "watermark" | "complete" | "failure", value: number | BinaryAggregateV1 | null) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold"); const result = new Jobs(this.ctx.storage).update(id, token, action, value); await this.ctx.storage.sync(); return result; }
  async createDraft(actor: string, key: string, digest: string, run: DraftRun): Promise<{ status: number; run?: DraftRun }> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (!this.hasRole(actor, "operator")) return { status: 403 };
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'create-draft' AND request_key = ?", actor, key).toArray()[0];
      if (prior) {
        const previous = JSON.parse(prior.response) as DraftRun;
        if (!sql.exec("SELECT id FROM runs WHERE id = ?", previous.runId).toArray().length) return { status: 409 };
        return prior.digest === digest ? { status: 201, run: previous } : { status: 409 };
      }
      if (sql.exec("SELECT id FROM runs WHERE flag_key = ?", run.flagKey).toArray().length) return { status: 409 };
      if (sql.exec("SELECT run_id FROM retention_intents WHERE flag_key = ?", run.flagKey).toArray().length) return { status: 409 };
      const response = JSON.stringify(run);
      sql.exec("INSERT INTO runs (id, flag_key, record) VALUES (?, ?, ?)", run.runId, run.flagKey, response);
      sql.exec("INSERT INTO admin_audit(run_id, actor, request_key, revision, action, at_ms) VALUES (?, ?, ?, ?, ?, ?)", run.runId, actor, key, run.revision, "create-draft", Date.now());
      sql.exec("INSERT INTO api_idempotency (actor, action, request_key, digest, response) VALUES (?, 'create-draft', ?, ?, ?)", actor, key, digest, response);
      return { status: 201, run };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async getDraft(runId: string): Promise<DraftRun | null> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const row = this.ctx.storage.sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
    return row ? JSON.parse(row.record) as DraftRun : null;
  }

  async claimPublish(runId: string, revision: number, actor: string, key: string, requestDigest: string, definition: string, digest: string, appId: string, approvalId?: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (!this.hasRole(actor, "operator")) return { status: 403 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404 };
      const run = JSON.parse(row.record) as DraftRun;
      if (run.revision !== revision) return { status: 409 };
      if ((this.env as Env).CFLAG_AUTHORITY_ENABLED) {
        const approval = sql.exec<{ approver: string; grant_version: number; executor: string | null; request_key: string | null }>("SELECT approver, grant_version, executor, request_key FROM publish_approvals WHERE id = ? AND run_id = ? AND revision = ? AND digest = ? AND app_id = ?", approvalId ?? "", runId, revision, digest, appId).toArray()[0];
        if (!approval || approval.approver === actor || !this.hasRole(approval.approver, "approver")) return { status: 403 };
        const grant = sql.exec<{ version: number }>("SELECT version FROM authority_grants WHERE actor = ?", approval.approver).one();
        if (grant.version !== approval.grant_version || (approval.executor && (approval.executor !== actor || approval.request_key !== key))) return { status: 403 };
      }
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'publish' AND request_key = ?", actor, key).toArray()[0];
      if (prior && prior.digest !== requestDigest) return { status: 409 };
      if (prior?.response) return { status: 200, run: JSON.parse(prior.response) as DraftRun };
      if (run.publicationState === "conflict") return { status: 409 };
      const intent = sql.exec<{ digest: string; definition: string; app_id: string; lease_until: number }>("SELECT digest, definition, app_id, lease_until FROM publish_intents WHERE run_id = ?", runId).toArray()[0];
      if (intent && (intent.digest !== digest || intent.definition !== definition || intent.app_id !== appId)) return { status: 409 };
      if (run.publicationState === "confirmed") {
        if (!prior) sql.exec("INSERT INTO api_idempotency(actor, action, request_key, digest, response) VALUES (?, 'publish', ?, ?, ?)", actor, key, requestDigest, row.record);
        return { status: 200, run };
      }
      if (intent && intent.lease_until > Date.now()) return { status: 503 };
      if ((this.env as Env).CFLAG_AUTHORITY_ENABLED) {
        const approval = sql.exec<{ executor: string | null }>("SELECT executor FROM publish_approvals WHERE id = ?", approvalId!).one();
        if (!approval.executor) {
          sql.exec("UPDATE publish_approvals SET executor = ?, request_key = ? WHERE id = ?", actor, key, approvalId!);
          sql.exec("INSERT INTO authority_audit(actor, action, subject, detail, at_ms) VALUES (?, 'execute-publish', ?, ?, ?)", actor, runId, approvalId!, Date.now());
        }
      }
      const token = crypto.randomUUID();
      const now = Date.now();
      if (!prior) sql.exec("INSERT INTO api_idempotency(actor, action, request_key, digest, response) VALUES (?, 'publish', ?, ?, '')", actor, key, requestDigest);
      if (!intent) sql.exec("INSERT INTO publish_intents(run_id, definition, digest, app_id, lease_token, lease_until) VALUES (?, ?, ?, ?, ?, ?)", runId, definition, digest, appId, token, now + 120000);
      else sql.exec("UPDATE publish_intents SET lease_token = ?, lease_until = ? WHERE run_id = ?", token, now + 120000, runId);
      run.publicationState = "publishing";
      run.desiredPolicy = { digest, appId };
      sql.exec("UPDATE runs SET record = ? WHERE id = ?", JSON.stringify(run), runId);
      sql.exec("INSERT INTO publish_audit(run_id,actor,request_key,revision,state,at_ms) VALUES (?,?,?,?,?,?)", runId, actor, key, revision, "publishing", now);
      return { status: 202, run, token };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async markLedgerInitialized(runId: string, token: string): Promise<boolean> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const intent = sql.exec<{ lease_token: string; lease_until: number }>("SELECT lease_token, lease_until FROM publish_intents WHERE run_id = ?", runId).toArray()[0];
      if (!intent || intent.lease_token !== token || intent.lease_until <= Date.now()) return false;
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).one();
      const run = JSON.parse(row.record) as DraftRun;
      run.ledgerInitialized = true;
      sql.exec("UPDATE runs SET record = ? WHERE id = ?", JSON.stringify(run), runId);
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }

  async finishPublish(runId: string, token: string, actor: string, key: string, state: "confirmed" | "conflict" | "retryable", testConfirmedAtMs?: number) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const intent = sql.exec<{ digest: string; app_id: string; lease_token: string; lease_until: number }>("SELECT digest, app_id, lease_token, lease_until FROM publish_intents WHERE run_id = ?", runId).toArray()[0];
      if (!intent || intent.lease_token !== token || intent.lease_until <= Date.now()) return { status: 503 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).one();
      const run = JSON.parse(row.record) as DraftRun;
      const now = Date.now();
      if (state === "confirmed") {
        run.publicationState = "confirmed";
        run.ledgerInitialized = true;
        run.confirmedPolicy = { digest: intent.digest, appId: intent.app_id };
        const confirmedAtMs = (this.env as Env).CFLAG_TEST_FAULTS && testConfirmedAtMs !== undefined ? testConfirmedAtMs : now;
        run.launchWarning = confirmedAtMs > run.startsAtMs - 60000;
      } else if (state === "conflict") run.publicationState = "conflict";
      sql.exec("UPDATE runs SET record = ? WHERE id = ?", JSON.stringify(run), runId);
      sql.exec("UPDATE publish_intents SET lease_token = NULL, lease_until = 0, failure = ? WHERE run_id = ?", state === "retryable" ? "transport" : null, runId);
      sql.exec("INSERT INTO publish_audit(run_id,actor,request_key,revision,state,at_ms) VALUES (?,?,?,?,?,?)", runId, actor, key, run.revision, state, now);
      if (state === "confirmed") sql.exec("UPDATE api_idempotency SET response = ? WHERE actor = ? AND action = 'publish' AND request_key = ?", JSON.stringify(run), actor, key);
      return state === "confirmed" ? { status: 200, run } : { status: state === "conflict" ? 409 : 503 };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async confirmFixture(runId: string): Promise<void> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const env = this.env as Env;
    if (!env.CFLAG_TEST_FAULTS) throw new Error("Test fixtures disabled");
    const run = await this.getDraft(runId);
    if (!run) throw new Error("Unknown run");
    run.publicationState = "confirmed";
    run.ledgerInitialized = true;
    this.ctx.storage.sql.exec("UPDATE runs SET record = ? WHERE id = ?", JSON.stringify(run), runId);
    await this.ctx.storage.sync();
  }

  async reserveOperation(operationId: string, inputDigest: string, record: string): Promise<Reservation> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    const result = this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql.exec<{ input_digest: string; record: string; completed: number }>("SELECT input_digest, record, completed FROM fixture_operations WHERE operation_id = ?", operationId).toArray()[0];
      if (existing) return existing.input_digest === inputDigest ? { ok: true as const, record: existing.record, completed: existing.completed === 1 } : { ok: false as const };
      this.ctx.storage.sql.exec("INSERT INTO fixture_operations (operation_id, input_digest, record) VALUES (?, ?, ?)", operationId, inputDigest, record);
      return { ok: true as const, record, completed: false };
    });
    await this.ctx.storage.sync();
    return result;
  }
  async getOperation(operationId: string): Promise<StoredOperation | null> {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    return this.ctx.storage.sql.exec<{ record: string; completed: number }>("SELECT record, completed FROM fixture_operations WHERE operation_id = ?", operationId).toArray()[0] ?? null;
  }
  async completeOperation(operationId: string) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    this.ctx.storage.sql.exec("UPDATE fixture_operations SET completed = 1 WHERE operation_id = ?", operationId);
    await this.ctx.storage.sync();
  }
}

export class Capture extends WorkerEntrypoint<Env, { producerId: string }> {
  async testRecoveryAppend(runId: string, input: unknown, fault?: "delay-after-admission" | "fail-after-sync"): Promise<CaptureResult> {
    if (this.env.CFLAG_TEST_FAULTS !== true || this.env.CFLAG_RECOVERY_TEST_GATE !== true || this.env.CFLAG_ENVIRONMENT !== "local" || this.env.CFLAG_POC_FIXTURES !== true) throw new Error("Recovery test unavailable");
    const run = fixtureRuns.find(candidate => candidate.runId === runId && candidate.project === this.env.CFLAG_PROJECT && candidate.environment === this.env.CFLAG_ENVIRONMENT);
    const normalized = normalizeFacts(input);
    if (!run || !normalized) throw new Error("Invalid recovery test input");
    const events = await hashFacts(normalized);
    const facts = this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId));
    return fault ? facts.testRecoveryAppend(run, events, "cflag-fixture", fault) : facts.append(run, events, false, "cflag-fixture");
  }
  async testRecoveryLifecycle(runId: string, action: LifecycleAction, revision: number, operationId: string, fault?: "delay-after-admission" | "fail-after-sync") {
    if (this.env.CFLAG_TEST_FAULTS !== true || this.env.CFLAG_RECOVERY_TEST_GATE !== true || this.env.CFLAG_ENVIRONMENT !== "local" || this.env.CFLAG_POC_FIXTURES !== true) throw new Error("Recovery test unavailable");
    const run = fixtureRuns.find(candidate => candidate.runId === runId && candidate.project === this.env.CFLAG_PROJECT && candidate.environment === this.env.CFLAG_ENVIRONMENT);
    if (!run) throw new Error("Unknown test run");
    const facts = this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId));
    return fault ? facts.testRecoveryLifecycle(run, action, revision, operationId, fault) : facts.applyLifecycle(run, action, revision, operationId);
  }
  async testRecoveryWatermark(runId: string, final: boolean, fault?: "delay-after-admission" | "fail-after-sync"): Promise<number> {
    if (this.env.CFLAG_TEST_FAULTS !== true || this.env.CFLAG_RECOVERY_TEST_GATE !== true || this.env.CFLAG_ENVIRONMENT !== "local" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(runId) || typeof final !== "boolean") throw new Error("Recovery test unavailable");
    const facts = this.env.FACTS.getByName(scopedFactsName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT, runId));
    return fault ? facts.testRecoveryWatermark(final, fault) : facts.watermark(final);
  }
  async testInitializeRecoveryFacts(runId: string): Promise<boolean> {
    if (!this.env.CFLAG_TEST_FAULTS || !this.env.CFLAG_RECOVERY_TEST_GATE || this.env.CFLAG_ENVIRONMENT !== "local" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(runId)) throw new Error("Recovery test unavailable");
    return this.env.FACTS.getByName(scopedFactsName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT, runId)).testInitializeRecoveryFacts();
  }
  async testInitializeRecoveryCatalog(): Promise<boolean> {
    if (!this.env.CFLAG_TEST_FAULTS || !this.env.CFLAG_RECOVERY_TEST_GATE || this.env.CFLAG_ENVIRONMENT !== "local") throw new Error("Recovery test unavailable");
    return this.env.CATALOG.getByName(scopedCatalogName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT)).testInitializeRecoveryCatalog();
  }
  async testRecoveryInventory(generation: number) {
    if (productionReleaseHeld(this.env as Env)) throw new Error("Production release hold");
    if (!this.env.CFLAG_TEST_FAULTS || !this.env.CFLAG_RECOVERY_TEST_GATE || this.env.CFLAG_ENVIRONMENT !== "local") throw new Error("Recovery test unavailable");
    return this.env.CATALOG.getByName(scopedCatalogName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT)).testRecoveryInventory(generation);
  }
  async testRecoveryMigration(action: string, value: number): Promise<boolean> {
    if (!this.env.CFLAG_TEST_FAULTS || !this.env.CFLAG_RECOVERY_TEST_GATE || this.env.CFLAG_ENVIRONMENT !== "local") throw new Error("Recovery test unavailable");
    return this.env.CATALOG.getByName(scopedCatalogName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT)).testRecoveryMigration(action, value);
  }
  async #confirmedDraft(runId: string): Promise<DraftRun | null> {
    const catalog = this.env.CATALOG.getByName(scopedCatalogName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT));
    const draft = await catalog.getDraft(runId);
    return draft?.publicationState === "confirmed" && draft.ledgerInitialized ? draft : null;
  }

  #allowsRun(producerId: string, runId: string): boolean {
    return this.env.CFLAG_PRODUCERS.includes(producerId) &&
      (producerId !== "cflag-benchmark" || (!!this.env.CFLAG_BENCHMARK_RUN_ID && runId === this.env.CFLAG_BENCHMARK_RUN_ID));
  }

  async conversionMetric(runId: string): Promise<string | null> {
    if (productionReleaseHeld(this.env)) throw new Error("Production release hold");
    if (!this.ctx.props?.producerId || !this.#allowsRun(this.ctx.props.producerId, runId)) return null;
    return (await this.#confirmedDraft(runId))?.conversionEvent ?? null;
  }

  async testManagedAggregate(runId: string, asOfMs: number, maxSequence: number): Promise<AggregateResult> {
    if (!this.env.CFLAG_TEST_FAULTS) return { ok: false, error: "unknown_run" };
    if (!Number.isSafeInteger(asOfMs) || asOfMs < 0 || !Number.isSafeInteger(maxSequence) || maxSequence < 0) return { ok: false, error: "invalid" };
    const run = await this.#confirmedDraft(runId);
    if (!run) return { ok: false, error: "unknown_run" };
    const facts = this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId));
    return { ok: true, aggregate: await facts.aggregate(asOfMs, maxSequence) };
  }

  async testRetireFacts(runId: string): Promise<boolean> {
    if (!this.env.CFLAG_TEST_FAULTS) return false;
    const run = await this.#confirmedDraft(runId);
    if (!run) return false;
    return this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId)).retire(factContract(run));
  }

  async append(runId: string, input: unknown, interruptBeforeCommit = false, testReceiptTime?: number, testEvidenceFault?: string): Promise<CaptureResult> {
    if (productionReleaseHeld(this.env)) throw new Error("Production release hold");
    if (!this.env.CFLAG_RECOVERY_TEST_GATE) return this.#append(runId, input, interruptBeforeCommit, testReceiptTime);
    if (!this.env.RECOVERY_GATE) throw new Error("Recovery admission unavailable");
    const gate = this.env.RECOVERY_GATE.getByName("recovery/" + scopeName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT));
    const producerId = this.ctx.props?.producerId;
    const safeId = /^[A-Za-z0-9_.:-]{1,128}$/;
    const normalized = normalizeFacts(input);
    const fingerprints = producerId && normalized ? await Promise.all((await hashFacts(normalized)).map(async ({ fact, digest }) => ({ eventRef: await captureEventReference(producerId, fact.eventId), factDigest: digest }))) : undefined;
    const context = producerId && safeId.test(runId) && safeId.test(producerId) ? { type: "capture" as const, runId, producerId, ...(fingerprints ? { events: fingerprints } : {}) } : undefined;
    const lease = await gate.begin("capture", context);
    if (!lease) throw new Error("Recovery hold");
    // Use the normalized snapshot that produced the evidence, rather than a
    // potentially changed input object after the admission RPC.
    const result = await this.#append(runId, normalized ?? input, interruptBeforeCommit, testReceiptTime);
    if (!result.ok) {
      if (!await gate.finish(lease.id)) throw new Error("Recovery capture lease was not released");
      return result;
    }
    if (this.env.CFLAG_TEST_FAULTS && this.env.CFLAG_ENVIRONMENT === "local" && testEvidenceFault === "before-evidence") throw new Error("Injected uncertainty before capture evidence");
    if (!producerId || !normalized || !fingerprints || !context?.events || result.receipts.length !== normalized.length || result.receipts.some((receipt, i) => receipt.producerId !== producerId || receipt.eventId !== normalized[i].eventId || !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1)) throw new Error("Capture evidence does not match receipts");
    if (!await gate.completeCapture(lease.id, result.receipts.map(receipt => receipt.sequence))) throw new Error("Capture evidence was not recorded");
    if (this.env.CFLAG_TEST_FAULTS && this.env.CFLAG_ENVIRONMENT === "local" && testEvidenceFault === "after-evidence") throw new Error("Injected uncertainty after capture evidence");
    return result;
  }

  async #append(runId: string, input: unknown, interruptBeforeCommit: boolean, testReceiptTime?: number): Promise<CaptureResult> {
    const producerId = this.ctx.props?.producerId;
    if (!producerId || !this.#allowsRun(producerId, runId)) return { ok: false, error: "unknown_run" };
    const fixture = this.env.CFLAG_POC_FIXTURES ? fixtureRuns.find((candidate) => candidate.runId === runId && candidate.project === this.env.CFLAG_PROJECT && candidate.environment === this.env.CFLAG_ENVIRONMENT) : undefined;
    const draft = fixture ? null : await this.#confirmedDraft(runId);
    const run = fixture ?? (draft && factContract(draft));
    if (!run) return { ok: false, error: "unknown_run" };
    const scope = { project: run.project, environment: run.environment, runId: run.runId, policyRevision: run.policyRevision };
    const startedAt = Date.now();
    try {
      const facts = normalizeFacts(input);
      if (!facts) {
        emitDiagnostic({ event: "capture_failure", scope, status: "invalid", durationMs: Date.now() - startedAt });
        return { ok: false, error: "invalid" };
      }
      const events = await hashFacts(facts);
      const result = await this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId)).append(run, events, this.env.CFLAG_TEST_FAULTS && interruptBeforeCommit, producerId, !!fixture, this.env.CFLAG_TEST_FAULTS ? testReceiptTime : undefined);
      const durationMs = Date.now() - startedAt;
      if (!result.ok) {
        const status = result.reason ?? result.error;
        const expectedHold = status === "enrollment_held" || status === "outside_outcome_window" || status === "delivery_closed";
        emitDiagnostic({ event: expectedHold ? "capture_held" : "capture_failure", scope, status, durationMs });
      }
      if (durationMs > this.env.CFLAG_CAPTURE_LAG_MS) emitDiagnostic({ event: "capture_lag", scope, status: result.ok ? "ok" : result.reason ?? result.error, durationMs });
      return result;
    } catch (error) {
      emitDiagnostic({ event: "capture_failure", scope, status: "unavailable", durationMs: Date.now() - startedAt });
      throw error;
    }

  }

  async benchmarkStats(runId: string) {
    if (this.ctx.props?.producerId !== "cflag-benchmark" || !this.#allowsRun("cflag-benchmark", runId)) throw new Error("Unavailable");
    const run = await this.#confirmedDraft(runId);
    if (!run) throw new Error("Unknown run");
    return await this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId)).benchmarkStats();
  }

  async testReport(action: string, id: string, token = "", value = 0) {
    if (!this.env.CFLAG_TEST_FAULTS) throw new Error("Test fixtures disabled");
    const catalog = this.env.CATALOG.getByName(scopedCatalogName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT));
    if (action === "claim") return catalog.claimReport(id);
    if (action === "watermark") return catalog.updateReport(id, token, "watermark", value);
    if (action === "failure") return catalog.updateReport(id, token, "failure", null);
    if (action === "complete") return catalog.updateReport(id, token, "complete", { schemaVersion: 1, control: { assigned: 0, mature: 0, converted: 0 }, treatment: { assigned: 0, mature: 0, converted: 0 }, crossoverSubjects: 0 });
    throw new Error("Invalid action");
  }

  async testLifecycleGate(runId: string, action: LifecycleAction, revision: number, operationId: string) {
    if (!this.env.CFLAG_TEST_FAULTS) throw new Error("Test fixtures disabled");
    const draft = await this.#confirmedDraft(runId);
    if (!draft) return null;
    const facts = this.env.FACTS.getByName(scopedFactsName(draft.project, draft.environment, draft.runId));
    return facts.applyLifecycle(factContract(draft), action, revision, operationId);
  }

  async setupFixture(runId: string): Promise<void> {
    if (!this.env.CFLAG_TEST_FAULTS) throw new Error("Test fixtures disabled");
    const catalog = this.env.CATALOG.getByName(scopedCatalogName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT));
    const draft = await catalog.getDraft(runId);
    if (!draft || draft.publicationState !== "draft") throw new Error("Unknown draft");
    const run = factContract(draft);
    const initialized = await this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId)).initialize(run);
    if (!initialized) throw new Error("Contract conflict");
    await catalog.confirmFixture(runId);
  }

  async reserveFixtureOperation(operationId: string, inputDigest: string, record: string): Promise<Reservation> {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    return await this.env.CATALOG.getByName(catalogName).reserveOperation(operationId, inputDigest, record);
  }
  async getFixtureOperation(operationId: string): Promise<StoredOperation | null> {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    return await this.env.CATALOG.getByName(catalogName).getOperation(operationId);
  }
  async completeFixtureOperation(operationId: string) {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    return this.env.CATALOG.getByName(catalogName).completeOperation(operationId);
  }

  async aggregateSmoke(runId: string, asOfMs: number, maxSequence: number): Promise<AggregateResult> {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) return { ok: false, error: "unknown_run" };
    return await this.env.REPORT_RUNNER.aggregate(runId, asOfMs, maxSequence);
  }

  async writeSmoke(marker: string) {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    await this.env.CATALOG.getByName(catalogName).writeMarker(marker);
    await this.env.FACTS.getByName(factsName).writeMarker(marker);
  }

  async readSmoke() {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    const catalog = await this.env.CATALOG.getByName(catalogName).readMarker();
    const facts = await this.env.FACTS.getByName(factsName).readMarker();
    const report = await this.env.REPORT_RUNNER.readSmoke();
    return { catalogName, factsName, catalog, facts, report };
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (productionReleaseHeld(env)) return new Response("Production release hold", { status: 503 });
    if (!env.CFLAG_RECOVERY_TEST_GATE) return handleAdmin(request, env, ctx);
    if (!env.RECOVERY_GATE) return new Response("Recovery admission unavailable", { status: 503 });
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    const retirement = request.method === "POST" ? /^\/v1\/runs\/([^/]+)\/retention$/.exec(new URL(request.url).pathname) : null;
    if (retirement) {
      const runId = retirement[1];
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(runId)) return new Response("Invalid run", { status: 400 });
      const lease = await gate.begin("control", { type: "retirement", runId });
      if (!lease) return new Response("Recovery hold", { status: 503 });
      const response = await handleAdmin(request, env, ctx);
      if (env.CFLAG_TEST_FAULTS && env.CFLAG_ENVIRONMENT === "local" && request.headers.get("X-Cflag-Test-Fault") === "recovery-lost-admin-result") throw new Error("Injected uncertain admin result");
      if (response.status === 200) {
        const body = await response.clone().json() as { status?: unknown };
        if (body.status === "retired" && !await gate.testCompleteRetirement(lease.id, runId)) throw new Error("Retirement completion was not recorded");
      }
      return response;
    }
    const result = await withAdmission(gate, "control", async () => {
      const response = await handleAdmin(request, env, ctx);
      if (env.CFLAG_TEST_FAULTS && env.CFLAG_ENVIRONMENT === "local" && request.headers.get("X-Cflag-Test-Fault") === "recovery-lost-admin-result") throw new Error("Injected uncertain admin result");
      return response;
    }, response => response.status >= 200 && response.status < 300);
    return result.admitted ? result.value : new Response("Recovery hold", { status: 503 });
  },
} satisfies ExportedHandler<Env>;
