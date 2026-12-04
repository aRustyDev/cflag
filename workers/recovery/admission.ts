import { DurableObject } from "cloudflare:workers";
import type { AdmissionContext, AdmissionKind } from "../../packages/recovery-admission";
import { TestRecoveryDecisions } from "./test-decisions";
import type { ExperimentCatalog } from "../api";
import type { ExperimentFacts } from "../api/facts";
import type { FixtureOperations } from "../fixture/managed";
import { scopedCatalogName, scopedFactsName, scopeName } from "../names";

interface RetirementTestEnv {
  CFLAG_RECOVERY_TEST_CONTROLS?: boolean;
  CFLAG_PROJECT: string;
  CFLAG_ENVIRONMENT: string;
  CATALOG?: DurableObjectNamespace<ExperimentCatalog>;
  FACTS?: DurableObjectNamespace<ExperimentFacts>;
  FIXTURE_OPERATIONS?: DurableObjectNamespace<FixtureOperations>;
}

export type RecoveryAdmissionState = "open" | "draining" | "held";
export type RecoveryAdmissionStatus = { state: RecoveryAdmissionState; generation: number; active: number };
export type RecoveryOutstandingOperation = { id: string; kind: AdmissionKind; generation: number | null; startedAtMs: number | null; context: AdmissionContext | null };
export type CaptureEvidence = { cursor: number; operationId: string; recordedAtMs: number; generation: number; context: Extract<AdmissionContext, { type: "capture" }>; sequences: number[] };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const safeIdentifier = /^[A-Za-z0-9_.:-]{1,128}$/;
function validContext(kind: AdmissionKind, context: unknown): context is AdmissionContext {
  if (!context || typeof context !== "object" || Array.isArray(context)) return false;
  const value = context as Record<string, unknown>;
  const keys = Object.keys(value);
  if (kind === "capture" && value.type === "capture") {
    if (!(keys.length === 3 || keys.length === 4) || !keys.every(key => ["type", "runId", "producerId", "events"].includes(key)) || typeof value.runId !== "string" || !safeIdentifier.test(value.runId) || typeof value.producerId !== "string" || !safeIdentifier.test(value.producerId)) return false;
    if (!("events" in value)) return true;
    return Array.isArray(value.events) && value.events.length >= 1 && value.events.length <= 50 && value.events.every((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const event = item as Record<string, unknown>;
      return Object.keys(event).length === 2 && typeof event.eventRef === "string" && /^[0-9a-f]{64}$/.test(event.eventRef) && typeof event.factDigest === "string" && /^[0-9a-f]{64}$/.test(event.factDigest);
    });
  }
  if (kind === "capture" && value.type === "facts-append") {
    if (keys.length !== 5 || !keys.every(key => ["type", "objectId", "runId", "producerId", "events"].includes(key)) || typeof value.objectId !== "string" || !/^[0-9a-f]{64}$/.test(value.objectId) || typeof value.runId !== "string" || !safeIdentifier.test(value.runId) || typeof value.producerId !== "string" || !safeIdentifier.test(value.producerId)) return false;
    return Array.isArray(value.events) && value.events.length >= 1 && value.events.length <= 50 && value.events.every((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const event = item as Record<string, unknown>;
      return Object.keys(event).length === 2 && typeof event.eventRef === "string" && /^[0-9a-f]{64}$/.test(event.eventRef) && typeof event.factDigest === "string" && /^[0-9a-f]{64}$/.test(event.factDigest);
    });
  }
  if (kind === "report" && value.type === "report-job") return keys.length === 2 && typeof value.jobId === "string" && uuid.test(value.jobId);
  if (kind === "control" && value.type === "facts-lifecycle") return keys.length === 5 && keys.every(key => ["type", "objectId", "action", "revision", "operationId"].includes(key)) && typeof value.objectId === "string" && /^[0-9a-f]{64}$/.test(value.objectId) && typeof value.action === "string" && ["pause", "resume", "stop", "rollback"].includes(value.action) && Number.isSafeInteger(value.revision) && (value.revision as number) >= 0 && typeof value.operationId === "string" && safeIdentifier.test(value.operationId);
  if (kind === "report" && value.type === "facts-watermark") return keys.length === 3 && keys.every(key => ["type", "objectId", "final"].includes(key)) && typeof value.objectId === "string" && /^[0-9a-f]{64}$/.test(value.objectId) && typeof value.final === "boolean";
  if (kind === "report" && value.type === "report-schedule") return (keys.length === 2 || (keys.length === 3 && typeof value.jobId === "string" && uuid.test(value.jobId))) && Number.isSafeInteger(value.scheduledAtMs) && (value.scheduledAtMs as number) >= 0 && keys.every(key => ["type", "scheduledAtMs", "jobId"].includes(key));
  if (kind === "control" && (value.type === "catalog-alarm" || value.type === "catalog-recovery")) return keys.length === 1;
  if (kind === "control" && value.type === "retirement") return keys.length === 2 && typeof value.runId === "string" && safeIdentifier.test(value.runId);
  return false;
}

/**
 * A durable admission barrier. This is not an authorization or reconciliation
 * system: a caller may open it only after independently verifying the recovery
 * decision. Its application binding is local and test-only; it is not a
 * complete production hold.
 *
 * Leases never expire automatically. An interrupted operation therefore keeps
 * the barrier draining until an operator resolves its outcome; allowing a
 * timeout to imply completion could admit a restore while a write is in flight.
 */
export class RecoveryAdmission extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_admission (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, generation INTEGER NOT NULL)");
    ctx.storage.sql.exec("INSERT OR IGNORE INTO recovery_admission(id, state, generation) VALUES (1, 'held', 0)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_hold_start (id INTEGER PRIMARY KEY CHECK(id = 1), generation INTEGER NOT NULL, started_at_ms INTEGER NOT NULL)");
    if ((env as { CFLAG_RECOVERY_AUTH_HOLD_ENABLED?: boolean }).CFLAG_RECOVERY_AUTH_HOLD_ENABLED === true) {
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_authenticated_holds (request_id TEXT PRIMARY KEY, actor TEXT NOT NULL, scope TEXT NOT NULL, expected_generation INTEGER NOT NULL, evidence_digest TEXT NOT NULL, observed_state TEXT NOT NULL, observed_generation INTEGER NOT NULL, observed_active INTEGER NOT NULL, recorded_at_ms INTEGER NOT NULL)");
    }
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_operations (id TEXT PRIMARY KEY, kind TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_operation_details (id TEXT PRIMARY KEY, generation INTEGER NOT NULL, started_at_ms INTEGER NOT NULL, context TEXT)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_report_claims (id TEXT PRIMARY KEY)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_catalog_deferred (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_catalog_alarm_clock (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL)");
    ctx.storage.sql.exec("INSERT OR IGNORE INTO recovery_catalog_alarm_clock(id, revision) SELECT 1, COALESCE(MAX(revision), 0) FROM recovery_catalog_deferred");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_capture_evidence (cursor INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL UNIQUE, recorded_at_ms INTEGER NOT NULL, generation INTEGER NOT NULL, context TEXT NOT NULL, sequences TEXT NOT NULL)");
    if ((env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS === true) new TestRecoveryDecisions(ctx.storage).prepare();
  }

  private testDecisions(): TestRecoveryDecisions {
    if ((this.env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS !== true) throw new Error("Recovery decision test unavailable");
    return new TestRecoveryDecisions(this.ctx.storage);
  }

  private heldForDecision(generation: number): boolean {
    const current = this.statusSync();
    return current.state === "held" && current.active === 0 && current.generation === generation && !this.ctx.storage.sql.exec("SELECT id FROM recovery_catalog_deferred WHERE id = 1").toArray().length;
  }

  async testStartCheckpoint(generation: number, actor: string, inventory: unknown) {
    const result = this.ctx.storage.transactionSync(() => this.heldForDecision(generation) ? this.testDecisions().startCheckpoint(generation, actor, inventory) : null);
    await this.ctx.storage.sync(); return result;
  }

  async testSealCheckpoint(generation: number, id: string, manifest: unknown, actor: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => this.heldForDecision(generation) && this.testDecisions().sealCheckpoint(generation, id, manifest, actor));
    await this.ctx.storage.sync(); return result;
  }

  async testCancelCheckpoint(generation: number, id: string, actor: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => this.heldForDecision(generation) && this.testDecisions().cancelCheckpoint(generation, id, actor));
    await this.ctx.storage.sync(); return result;
  }

  async testRecoveryManifest(caseId: string, generation: number) {
    return this.ctx.storage.transactionSync(() => this.heldForDecision(generation) ? this.testDecisions().recoveryManifest(caseId, generation) : null);
  }

  async testClaimRestore(caseId: string, generation: number, name: string, actor: string) {
    const result = this.ctx.storage.transactionSync(() => this.heldForDecision(generation) ? this.testDecisions().claimRestore(caseId, generation, name, actor) : null);
    await this.ctx.storage.sync(); return result;
  }

  async testMarkRestoreScheduled(caseId: string, generation: number, name: string, token: string, undo: string, actor: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => this.heldForDecision(generation) && this.testDecisions().markRestoreScheduled(caseId, generation, name, token, undo, actor));
    await this.ctx.storage.sync(); return result;
  }

  async testRestoreScheduled(caseId: string, generation: number, name: string): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => this.heldForDecision(generation) && this.testDecisions().restoreScheduled(caseId, generation, name));
  }

  async testRestoreUndo(caseId: string, generation: number, name: string): Promise<string | null> {
    return this.ctx.storage.transactionSync(() => this.heldForDecision(generation) ? this.testDecisions().restoreUndo(caseId, generation, name) : null);
  }

  async testVerifyRestore(caseId: string, generation: number, name: string, actor: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => this.heldForDecision(generation) && this.testDecisions().verifyRestore(caseId, generation, name, actor));
    await this.ctx.storage.sync(); return result;
  }

  async testBeginRecovery(generation: number, checkpointId: string, actor: string) {
    const result = this.ctx.storage.transactionSync(() => {
      if (!this.heldForDecision(generation)) return null;
      const hold = this.ctx.storage.sql.exec<{ started_at_ms: number }>("SELECT started_at_ms FROM recovery_hold_start WHERE id = 1 AND generation = ?", generation).toArray()[0];
      return hold ? this.testDecisions().begin(generation, checkpointId, actor, hold.started_at_ms) : null;
    });
    await this.ctx.storage.sync(); return result;
  }

  async testRecordEvidence(caseId: string, generation: number, cursor: number, verdict: "matched" | "missing" | "conflict", actor: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => this.heldForDecision(generation) && this.testDecisions().record(caseId, generation, cursor, verdict, actor));
    await this.ctx.storage.sync(); return result;
  }

  async testAcceptLoss(caseId: string, generation: number, cursor: number, actor: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => this.heldForDecision(generation) && this.testDecisions().acceptLoss(caseId, generation, cursor, actor));
    await this.ctx.storage.sync(); return result;
  }

  async testApproveRecovery(caseId: string, generation: number, actor: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => this.heldForDecision(generation) && this.testDecisions().approve(caseId, generation, actor));
    await this.ctx.storage.sync(); return result;
  }

  async testRecoveryStatus(caseId: string) { return this.ctx.storage.transactionSync(() => this.testDecisions().status(caseId)); }

  private statusSync(): RecoveryAdmissionStatus {
    const row = this.ctx.storage.sql.exec<{ state: RecoveryAdmissionState; generation: number }>("SELECT state, generation FROM recovery_admission WHERE id = 1").one();
    const active = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM recovery_operations").one().n;
    return { state: row.state, generation: row.generation, active };
  }

  async status(): Promise<RecoveryAdmissionStatus> {
    return this.ctx.storage.transactionSync(() => this.statusSync());
  }

  /** Read bounded operation context; inspection does not authorize a release. */
  async outstanding(after = "", limit = 50): Promise<{ operations: RecoveryOutstandingOperation[]; next: string | null }> {
    if (after !== "" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(after)) throw new Error("Invalid recovery operation cursor");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid recovery operation page size");
    return this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec<{ id: string; kind: AdmissionKind; generation: number | null; started_at_ms: number | null; context: string | null }>(
        "SELECT o.id, o.kind, d.generation, d.started_at_ms, d.context FROM recovery_operations o LEFT JOIN recovery_operation_details d ON d.id = o.id WHERE o.id > ? ORDER BY o.id LIMIT ?", after, limit + 1,
      ).toArray();
      const operations = rows.slice(0, limit).map(row => ({ id: row.id, kind: row.kind, generation: row.generation, startedAtMs: row.started_at_ms, context: row.context === null ? null : JSON.parse(row.context) as AdmissionContext }));
      return { operations, next: rows.length > limit ? operations[operations.length - 1].id : null };
    });
  }

  async begin(kind: AdmissionKind, context?: AdmissionContext): Promise<{ id: string; generation: number } | null> {
    if (!["capture", "control", "report"].includes(kind)) throw new Error("Invalid recovery operation kind");
    if (context !== undefined && !validContext(kind, context)) throw new Error("Invalid recovery operation context");
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.statusSync();
      if (current.state !== "open") return null;
      const id = crypto.randomUUID();
      this.ctx.storage.sql.exec("INSERT INTO recovery_operations(id, kind) VALUES (?, ?)", id, kind);
      this.ctx.storage.sql.exec("INSERT INTO recovery_operation_details(id, generation, started_at_ms, context) VALUES (?, ?, ?, ?)", id, current.generation, Date.now(), context === undefined ? null : JSON.stringify(context));
      return { id, generation: current.generation };
    });
    await this.ctx.storage.sync();
    return result;
  }

  /** Persist receipt evidence before releasing a successful capture lease. */
  async completeCapture(id: string, sequences: number[]): Promise<boolean> {
    if ((this.env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS !== true) return false;
    if (!uuid.test(id) || !Array.isArray(sequences) || sequences.length < 1 || sequences.length > 50 || sequences.some(sequence => !Number.isSafeInteger(sequence) || sequence < 1)) return false;
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ generation: number; context: string | null }>("SELECT d.generation, d.context FROM recovery_operation_details d JOIN recovery_operations o ON o.id = d.id WHERE o.id = ? AND o.kind = 'capture'", id).toArray()[0];
      if (!row?.context) return false;
      const context: unknown = JSON.parse(row.context);
      if (!validContext("capture", context) || context.type !== "capture" || !context.events || context.events.length !== sequences.length) return false;
      this.ctx.storage.sql.exec("INSERT INTO recovery_capture_evidence(operation_id, recorded_at_ms, generation, context, sequences) VALUES (?, ?, ?, ?, ?)", id, Date.now(), row.generation, row.context, JSON.stringify(sequences));
      this.ctx.storage.sql.exec("DELETE FROM recovery_operations WHERE id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM recovery_operation_details WHERE id = ?", id);
      const current = this.statusSync();
      if (current.state === "draining" && current.active === 0) this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = 'held' WHERE id = 1");
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }

  async captureEvidence(after = 0, limit = 50): Promise<{ records: CaptureEvidence[]; next: number | null }> {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid capture evidence cursor or page size");
    const rows = this.ctx.storage.sql.exec<{ cursor: number; operation_id: string; recorded_at_ms: number; generation: number; context: string; sequences: string }>("SELECT cursor, operation_id, recorded_at_ms, generation, context, sequences FROM recovery_capture_evidence WHERE cursor > ? ORDER BY cursor LIMIT ?", after, limit + 1).toArray();
    const records = rows.slice(0, limit).map(row => ({ cursor: row.cursor, operationId: row.operation_id, recordedAtMs: row.recorded_at_ms, generation: row.generation, context: JSON.parse(row.context) as Extract<AdmissionContext, { type: "capture" }>, sequences: JSON.parse(row.sequences) as number[] }));
    return { records, next: rows.length > limit ? records[records.length - 1].cursor : null };
  }

  private markCatalogAlarmPending(): number {
    const revision = this.ctx.storage.sql.exec<{ revision: number }>("UPDATE recovery_catalog_alarm_clock SET revision = revision + 1 WHERE id = 1 RETURNING revision").one().revision;
    this.ctx.storage.sql.exec("INSERT INTO recovery_catalog_deferred(id, revision) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision", revision);
    return revision;
  }

  /** Local test only: record a pending alarm before scheduling it. */
  async testRecordCatalogAlarmIntent(id: string): Promise<number | null> {
    if ((this.env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS !== true || !uuid.test(id)) return null;
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ context: string | null }>("SELECT d.context FROM recovery_operation_details d JOIN recovery_operations o ON o.id = d.id WHERE o.id = ? AND o.kind = 'control'", id).toArray()[0];
      if (!row?.context) return null;
      const context: unknown = JSON.parse(row.context);
      if (!validContext("control", context) || context.type !== "catalog-alarm") return null;
      return this.markCatalogAlarmPending();
    });
    await this.ctx.storage.sync();
    return result;
  }

  /** Admit an alarm or durably record that its migration needs reconciliation. */
  async beginCatalogAlarm(): Promise<{ id: string; generation: number } | null> {
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.statusSync();
      if (current.state !== "open") {
        this.markCatalogAlarmPending();
        return null;
      }
      const id = crypto.randomUUID();
      this.ctx.storage.sql.exec("INSERT INTO recovery_operations(id, kind) VALUES (?, 'control')", id);
      this.ctx.storage.sql.exec("INSERT INTO recovery_operation_details(id, generation, started_at_ms, context) VALUES (?, ?, ?, ?)", id, current.generation, Date.now(), JSON.stringify({ type: "catalog-alarm" }));
      return { id, generation: current.generation };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async deferredCatalog(): Promise<{ revision: number } | null> {
    return this.ctx.storage.sql.exec<{ revision: number }>("SELECT revision FROM recovery_catalog_deferred WHERE id = 1").toArray()[0] ?? null;
  }

  /** Test-only callers must independently authorize and reconcile this work. */
  async beginCatalogRecovery(generation: number): Promise<{ id: string; revision: number } | null> {
    if ((this.env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS !== true) return null;
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.statusSync();
      const pending = this.ctx.storage.sql.exec<{ revision: number }>("SELECT revision FROM recovery_catalog_deferred WHERE id = 1").toArray()[0];
      if (current.state !== "held" || current.active !== 0 || current.generation !== generation || !pending) return null;
      const id = crypto.randomUUID();
      this.ctx.storage.sql.exec("INSERT INTO recovery_operations(id, kind) VALUES (?, 'control')", id);
      this.ctx.storage.sql.exec("INSERT INTO recovery_operation_details(id, generation, started_at_ms, context) VALUES (?, ?, ?, ?)", id, generation, Date.now(), JSON.stringify({ type: "catalog-recovery" }));
      this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = 'draining' WHERE id = 1");
      return { id, revision: pending.revision };
    });
    await this.ctx.storage.sync();
    return result;
  }

  /** A later deferred alarm invalidates the observed revision and keeps the hold. */
  async completeCatalogRecovery(id: string, revision: number): Promise<boolean> {
    if ((this.env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS !== true) return false;
    if (!uuid.test(id) || !Number.isSafeInteger(revision) || revision < 1) return false;
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.statusSync();
      const operation = this.ctx.storage.sql.exec<{ context: string | null }>("SELECT d.context FROM recovery_operation_details d JOIN recovery_operations o ON o.id = d.id WHERE o.id = ? AND o.kind = 'control'", id).toArray()[0];
      const pending = this.ctx.storage.sql.exec<{ revision: number }>("SELECT revision FROM recovery_catalog_deferred WHERE id = 1").toArray()[0];
      if (current.state !== "draining" || !operation?.context || JSON.parse(operation.context).type !== "catalog-recovery" || pending?.revision !== revision) return false;
      this.ctx.storage.sql.exec("DELETE FROM recovery_catalog_deferred WHERE id = 1");
      this.ctx.storage.sql.exec("DELETE FROM recovery_operations WHERE id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM recovery_operation_details WHERE id = ?", id);
      if (this.statusSync().active === 0) this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = 'held' WHERE id = 1");
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }

  /** Record which job a scheduled invocation is about to attempt. */
  async selectScheduledJob(id: string, jobId: string): Promise<boolean> {
    if (!uuid.test(id) || !uuid.test(jobId)) throw new Error("Invalid recovery operation identifier");
    const updated = this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ context: string | null }>("SELECT d.context FROM recovery_operation_details d JOIN recovery_operations o ON o.id = d.id WHERE o.id = ? AND o.kind = 'report'", id).toArray()[0];
      if (!row?.context) return false;
      const context: unknown = JSON.parse(row.context);
      if (!validContext("report", context) || context.type !== "report-schedule") return false;
      this.ctx.storage.sql.exec("UPDATE recovery_operation_details SET context = ? WHERE id = ?", JSON.stringify({ ...context, jobId }), id);
      return true;
    });
    await this.ctx.storage.sync();
    return updated;
  }

  /** Test-only one-use claim of a report reservation made before dispatch. */
  async testClaimReservedReport(id: string, generation: number, jobId: string): Promise<boolean> {
    if ((this.env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS !== true || !uuid.test(id) || !uuid.test(jobId) || !Number.isSafeInteger(generation) || generation < 0) return false;
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ generation: number; context: string | null }>("SELECT d.generation, d.context FROM recovery_operation_details d JOIN recovery_operations o ON o.id = d.id WHERE o.id = ? AND o.kind = 'report'", id).toArray()[0];
      if (!row?.context || row.generation !== generation) return false;
      const context: unknown = JSON.parse(row.context);
      if (!validContext("report", context) || context.type !== "report-job" || context.jobId !== jobId) return false;
      const current = this.statusSync();
      if (!((current.state === "open" && current.generation === generation) || (current.state === "draining" && current.generation === generation + 1))) return false;
      return !!this.ctx.storage.sql.exec("INSERT OR IGNORE INTO recovery_test_report_claims(id) VALUES (?)", id).rowsWritten;
    });
    await this.ctx.storage.sync(); return result;
  }

  /** Local-only runner assertion; it does not independently prove settlement. */
  async testCompleteReservedReport(id: string, generation: number, jobId: string): Promise<boolean> {
    if ((this.env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS !== true || !uuid.test(id) || !uuid.test(jobId) || !Number.isSafeInteger(generation) || generation < 0) return false;
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ generation: number; context: string | null }>("SELECT d.generation, d.context FROM recovery_operation_details d JOIN recovery_operations o ON o.id = d.id JOIN recovery_test_report_claims c ON c.id = o.id WHERE o.id = ? AND o.kind = 'report'", id).toArray()[0];
      if (!row?.context || row.generation !== generation) return false;
      const context: unknown = JSON.parse(row.context);
      if (!validContext("report", context) || context.type !== "report-job" || context.jobId !== jobId) return false;
      this.ctx.storage.sql.exec("DELETE FROM recovery_test_report_claims WHERE id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM recovery_operations WHERE id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM recovery_operation_details WHERE id = ?", id);
      const current = this.statusSync();
      if (current.state === "draining" && current.active === 0) this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = 'held' WHERE id = 1");
      return true;
    });
    await this.ctx.storage.sync(); return result;
  }

  async finish(id: string): Promise<boolean> {
    if ((this.env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS !== true) return false;
    const result = this.ctx.storage.transactionSync(() => {
      const detail = this.ctx.storage.sql.exec<{ kind: AdmissionKind; detail_id: string | null; context: string | null }>("SELECT o.kind, d.id AS detail_id, d.context FROM recovery_operations o LEFT JOIN recovery_operation_details d ON d.id = o.id WHERE o.id = ?", id).toArray()[0];
      if (!detail) return false;
      if (detail.kind === "control" && !detail.detail_id) return false;
      if (detail.context) {
        const context: unknown = JSON.parse(detail.context);
        if (!validContext(detail.kind, context) || context.type === "retirement") return false;
      }
      // A claimed dispatch may still be executing. A generic resolution must
      // not race the runner and erase its reservation.
      if (this.ctx.storage.sql.exec("SELECT id FROM recovery_test_report_claims WHERE id = ?", id).toArray().length) return false;
      const deleted = this.ctx.storage.sql.exec("DELETE FROM recovery_operations WHERE id = ?", id).rowsWritten;
      if (!deleted) return false;
      this.ctx.storage.sql.exec("DELETE FROM recovery_operation_details WHERE id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM recovery_test_report_claims WHERE id = ?", id);
      const current = this.statusSync();
      if (current.state === "draining" && current.active === 0) {
        this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = 'held' WHERE id = 1");
      }
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }

  /** Local test caller may use this only after the retirement handler reports completion. */
  async testCompleteRetirement(id: string, runId: string): Promise<boolean> {
    const env = this.env as RetirementTestEnv;
    if (!env.CFLAG_RECOVERY_TEST_CONTROLS || env.CFLAG_ENVIRONMENT !== "local" || !env.CATALOG || !env.FACTS || !env.FIXTURE_OPERATIONS || !uuid.test(id) || !safeIdentifier.test(runId)) return false;
    const current = this.ctx.storage.sql.exec<{ context: string | null }>("SELECT d.context FROM recovery_operation_details d JOIN recovery_operations o ON o.id = d.id WHERE o.id = ? AND o.kind = 'control'", id).toArray()[0];
    if (!current?.context) return false;
    const original: unknown = JSON.parse(current.context);
    if (!validContext("control", original) || original.type !== "retirement" || original.runId !== runId) return false;
    try {
      const [catalog, facts, fixture] = await Promise.all([
        env.CATALOG.getByName(scopedCatalogName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT)).testRetirementEvidence(runId),
        env.FACTS.getByName(scopedFactsName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT, runId)).testRetirementEvidence(runId),
        env.FIXTURE_OPERATIONS.getByName(scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT)).testRetirementEvidence(runId),
      ]);
      if (!catalog || !facts || !fixture) return false;
    } catch { return false; }
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ context: string | null }>("SELECT d.context FROM recovery_operation_details d JOIN recovery_operations o ON o.id = d.id WHERE o.id = ? AND o.kind = 'control'", id).toArray()[0];
      if (!row?.context) return false;
      const context: unknown = JSON.parse(row.context);
      if (!validContext("control", context) || context.type !== "retirement" || context.runId !== runId) return false;
      this.ctx.storage.sql.exec("DELETE FROM recovery_operations WHERE id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM recovery_operation_details WHERE id = ?", id);
      const current = this.statusSync();
      if (current.state === "draining" && current.active === 0) this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = 'held' WHERE id = 1");
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }

  async hold(): Promise<RecoveryAdmissionStatus> {
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.statusSync();
      if (current.state === "open") {
        this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = ?, generation = generation + 1 WHERE id = 1", current.active ? "draining" : "held");
        this.ctx.storage.sql.exec("INSERT INTO recovery_hold_start(id, generation, started_at_ms) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, started_at_ms = excluded.started_at_ms", current.generation + 1, Date.now());
      }
      return this.statusSync();
    });
    await this.ctx.storage.sync();
    return result;
  }

  /**
   * Restricted-binding prototype. The caller must authenticate and journal the
   * request before invoking this method. A direct namespace binding bypasses
   * that boundary. No production configuration enables this method.
   *
   * While this coordinator history is retained, idempotent replays return the
   * original observation without reapplying a hold. PITR can erase that history
   * and permit replay; the observation is not current-state evidence.
   */
  async requestAuthenticatedHold(input: { requestId: string; actor: string; scope: string; generation: number; evidenceDigest: string }): Promise<
    | { result: "applied" | "duplicate"; observed: RecoveryAdmissionStatus }
    | { result: "stale" | "conflict" }
  > {
    const env = this.env as { CFLAG_RECOVERY_AUTH_HOLD_ENABLED?: boolean; CFLAG_PROJECT?: string; CFLAG_ENVIRONMENT?: string };
    if (env.CFLAG_RECOVERY_AUTH_HOLD_ENABLED !== true) throw new Error("Authenticated recovery hold unavailable");
    if (!input || typeof input.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.requestId) ||
        typeof input.actor !== "string" || !safeIdentifier.test(input.actor) || input.actor.startsWith("service:") ||
        typeof env.CFLAG_PROJECT !== "string" || !safeIdentifier.test(env.CFLAG_PROJECT) || typeof env.CFLAG_ENVIRONMENT !== "string" || !safeIdentifier.test(env.CFLAG_ENVIRONMENT) ||
        input.scope !== `${env.CFLAG_PROJECT}/${env.CFLAG_ENVIRONMENT}` || !Number.isSafeInteger(input.generation) || input.generation < 0 ||
        typeof input.evidenceDigest !== "string" || !/^[0-9a-f]{64}$/.test(input.evidenceDigest)) throw new Error("Invalid authenticated hold request");
    const result = this.ctx.storage.transactionSync(() => {
      const prior = this.ctx.storage.sql.exec<{ actor: string; scope: string; expected_generation: number; evidence_digest: string; observed_state: RecoveryAdmissionState; observed_generation: number; observed_active: number }>("SELECT actor, scope, expected_generation, evidence_digest, observed_state, observed_generation, observed_active FROM recovery_authenticated_holds WHERE request_id = ?", input.requestId).toArray()[0];
      if (prior) {
        if (prior.actor !== input.actor || prior.scope !== input.scope || prior.expected_generation !== input.generation || prior.evidence_digest !== input.evidenceDigest) return { result: "conflict" as const };
        return { result: "duplicate" as const, observed: { state: prior.observed_state, generation: prior.observed_generation, active: prior.observed_active } };
      }
      const before = this.statusSync();
      if (!Number.isSafeInteger(before.generation) || before.generation < 0 || !["open", "held", "draining"].includes(before.state) || (before.state === "held" && before.active !== 0)) throw new Error("Invalid recovery state");
      if (before.generation !== input.generation) return { result: "stale" as const };
      if (before.state === "open" && before.generation === Number.MAX_SAFE_INTEGER) throw new Error("Recovery generation exhausted");
      const observed: RecoveryAdmissionStatus = before.state === "open"
        ? { state: before.active ? "draining" : "held", generation: before.generation + 1, active: before.active }
        : before;
      // Intent and transition commit atomically. Storage acknowledgement is
      // awaited before responding; a lost response may be retried by ID.
      const now = Date.now();
      this.ctx.storage.sql.exec("INSERT INTO recovery_authenticated_holds(request_id, actor, scope, expected_generation, evidence_digest, observed_state, observed_generation, observed_active, recorded_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", input.requestId, input.actor, input.scope, input.generation, input.evidenceDigest, observed.state, observed.generation, observed.active, now);
      if (before.state === "open") {
        this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = ?, generation = ? WHERE id = 1", observed.state, observed.generation);
        this.ctx.storage.sql.exec("INSERT INTO recovery_hold_start(id, generation, started_at_ms) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, started_at_ms = excluded.started_at_ms", observed.generation, now);
      }
      return { result: "applied" as const, observed };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async open(generation: number): Promise<boolean> {
    if ((this.env as { CFLAG_RECOVERY_TEST_CONTROLS?: boolean }).CFLAG_RECOVERY_TEST_CONTROLS !== true) return false;
    if (!Number.isSafeInteger(generation) || generation < 0) return false;
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.statusSync();
      if (current.state !== "held" || current.active !== 0 || current.generation !== generation || this.ctx.storage.sql.exec("SELECT id FROM recovery_catalog_deferred WHERE id = 1").toArray().length) return false;
      if (this.testDecisions().checkpointInProgress() || !this.testDecisions().completeOnOpen(generation)) return false;
      this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = 'open' WHERE id = 1");
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }
}
