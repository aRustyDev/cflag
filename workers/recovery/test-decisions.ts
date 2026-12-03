// Synthetic rehearsals only. Actors and observations supplied here are not authenticated.
const hourMs = 3_600_000;
const actorPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const safeActor = (value: unknown): value is string => typeof value === "string" && actorPattern.test(value);
const safeUuid = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
type Verdict = "matched" | "missing" | "conflict";
type CaseRow = { id: string; generation: number; checkpoint_id: string; started_at_ms: number; end_cursor: number; state: string; approved_by: string | null };
type CheckpointRow = { id: string; generation: number; captured_at_ms: number; evidence_cursor: number };

export class TestRecoveryDecisions {
  constructor(private storage: DurableObjectStorage) {}
  prepare(): void {
    const sql = this.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_checkpoints (id TEXT PRIMARY KEY, generation INTEGER NOT NULL, captured_at_ms INTEGER NOT NULL, evidence_cursor INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_cases (id TEXT PRIMARY KEY, generation INTEGER NOT NULL, checkpoint_id TEXT NOT NULL, started_at_ms INTEGER NOT NULL, end_cursor INTEGER NOT NULL, state TEXT NOT NULL, approved_by TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_checks (case_id TEXT NOT NULL, cursor INTEGER NOT NULL, verdict TEXT NOT NULL, loss_accepted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(case_id, cursor))");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_expected (case_id TEXT NOT NULL, cursor INTEGER NOT NULL, operation_id TEXT NOT NULL, recorded_at_ms INTEGER NOT NULL, generation INTEGER NOT NULL, context TEXT NOT NULL, sequences TEXT NOT NULL, PRIMARY KEY(case_id, cursor))");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT, action TEXT NOT NULL, cursor INTEGER, actor TEXT NOT NULL, at_ms INTEGER NOT NULL)");
  }
  private active(): CaseRow | null {
    return this.storage.sql.exec<CaseRow>("SELECT * FROM recovery_test_cases WHERE state != 'completed' LIMIT 1").toArray()[0] ?? null;
  }
  private audit(caseId: string | null, action: string, cursor: number | null, actor: string): void {
    this.storage.sql.exec("INSERT INTO recovery_test_audit(case_id, action, cursor, actor, at_ms) VALUES (?, ?, ?, ?, ?)", caseId, action, cursor, actor, Date.now());
  }
  private evidenceCursor(): number {
    return this.storage.sql.exec<{ cursor: number }>("SELECT COALESCE(MAX(cursor), 0) AS cursor FROM recovery_capture_evidence").one().cursor;
  }
  private checkpoint(id: string): CheckpointRow | null {
    return this.storage.sql.exec<CheckpointRow>("SELECT * FROM recovery_test_checkpoints WHERE id = ?", id).toArray()[0] ?? null;
  }
  private case(id: string): CaseRow | null {
    return this.storage.sql.exec<CaseRow>("SELECT * FROM recovery_test_cases WHERE id = ?", id).toArray()[0] ?? null;
  }
  private ready(record: CaseRow, now: number): boolean {
    const checkpoint = this.checkpoint(record.checkpoint_id);
    if (!checkpoint || checkpoint.evidence_cursor > record.end_cursor || record.started_at_ms < checkpoint.captured_at_ms || record.started_at_ms - checkpoint.captured_at_ms > hourMs || now < record.started_at_ms || now - record.started_at_ms > hourMs || this.evidenceCursor() !== record.end_cursor) return false;
    const expected = this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM recovery_test_expected WHERE case_id = ?", record.id).one().n;
    const present = this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM recovery_capture_evidence WHERE cursor <= ?", record.end_cursor).one().n;
    if (expected !== present) return false;
    const incomplete = this.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM recovery_test_expected x
      LEFT JOIN recovery_capture_evidence e ON e.cursor = x.cursor
      LEFT JOIN recovery_test_checks c ON c.case_id = x.case_id AND c.cursor = x.cursor
      WHERE x.case_id = ? AND (e.cursor IS NULL OR e.operation_id != x.operation_id OR e.recorded_at_ms != x.recorded_at_ms OR e.generation != x.generation OR e.context != x.context OR e.sequences != x.sequences OR c.cursor IS NULL OR c.verdict NOT IN ('matched', 'missing') OR (c.verdict = 'missing' AND (x.cursor <= ? OR c.loss_accepted != 1)))`, record.id, checkpoint.evidence_cursor).one().n;
    return incomplete === 0;
  }
  checkpointNow(generation: number, actor: string): { id: string; capturedAtMs: number; evidenceCursor: number } | null {
    if (!safeActor(actor) || this.active()) return null;
    const id = crypto.randomUUID(), capturedAtMs = Date.now(), evidenceCursor = this.evidenceCursor();
    this.storage.sql.exec("INSERT INTO recovery_test_checkpoints(id, generation, captured_at_ms, evidence_cursor) VALUES (?, ?, ?, ?)", id, generation, capturedAtMs, evidenceCursor);
    this.audit(null, "checkpoint", null, actor);
    return { id, capturedAtMs, evidenceCursor };
  }
  begin(generation: number, checkpointId: string, actor: string): { id: string; endCursor: number } | null {
    if (!safeUuid(checkpointId) || !safeActor(actor) || this.active()) return null;
    const checkpoint = this.checkpoint(checkpointId);
    if (!checkpoint || checkpoint.generation > generation) return null;
    const id = crypto.randomUUID(), endCursor = this.evidenceCursor();
    this.storage.sql.exec("INSERT INTO recovery_test_cases(id, generation, checkpoint_id, started_at_ms, end_cursor, state) VALUES (?, ?, ?, ?, ?, 'reconciling')", id, generation, checkpointId, Date.now(), endCursor);
    this.storage.sql.exec("INSERT INTO recovery_test_expected(case_id, cursor, operation_id, recorded_at_ms, generation, context, sequences) SELECT ?, cursor, operation_id, recorded_at_ms, generation, context, sequences FROM recovery_capture_evidence WHERE cursor <= ?", id, endCursor);
    this.audit(id, "begin", null, actor);
    return { id, endCursor };
  }
  record(caseId: string, generation: number, cursor: number, verdict: Verdict, actor: string): boolean {
    if (!safeUuid(caseId) || !safeActor(actor) || !Number.isSafeInteger(cursor) || cursor < 1 || !["matched", "missing", "conflict"].includes(verdict)) return false;
    const record = this.case(caseId);
    if (!record || record.state !== "reconciling" || record.generation !== generation || cursor > record.end_cursor || !this.storage.sql.exec("SELECT e.cursor FROM recovery_test_expected x JOIN recovery_capture_evidence e ON e.cursor = x.cursor WHERE x.case_id = ? AND x.cursor = ?", caseId, cursor).toArray().length) return false;
    this.storage.sql.exec("INSERT INTO recovery_test_checks(case_id, cursor, verdict, loss_accepted) VALUES (?, ?, ?, 0) ON CONFLICT(case_id, cursor) DO UPDATE SET verdict = excluded.verdict, loss_accepted = 0", caseId, cursor, verdict);
    this.audit(caseId, `check:${verdict}`, cursor, actor);
    return true;
  }
  acceptLoss(caseId: string, generation: number, cursor: number, actor: string): boolean {
    if (!safeUuid(caseId) || !safeActor(actor) || !Number.isSafeInteger(cursor) || cursor < 1) return false;
    const record = this.case(caseId), checkpoint = record && this.checkpoint(record.checkpoint_id);
    if (!record || !checkpoint || record.state !== "reconciling" || record.generation !== generation || cursor <= checkpoint.evidence_cursor || cursor > record.end_cursor) return false;
    const result = this.storage.sql.exec("UPDATE recovery_test_checks SET loss_accepted = 1 WHERE case_id = ? AND cursor = ? AND verdict = 'missing'", caseId, cursor);
    if (!result.rowsWritten) return false;
    this.audit(caseId, "accept-post-checkpoint-loss", cursor, actor);
    return true;
  }
  approve(caseId: string, generation: number, actor: string): boolean {
    if (!safeUuid(caseId) || !safeActor(actor)) return false;
    const record = this.case(caseId);
    if (!record || record.state !== "reconciling" || record.generation !== generation || !this.ready(record, Date.now())) return false;
    this.storage.sql.exec("UPDATE recovery_test_cases SET state = 'approved', approved_by = ? WHERE id = ?", actor, caseId);
    this.audit(caseId, "approve", null, actor);
    return true;
  }
  status(caseId: string): { state: string; generation: number; endCursor: number; ready: boolean } | null {
    const record = this.case(caseId);
    return record ? { state: record.state, generation: record.generation, endCursor: record.end_cursor, ready: this.ready(record, Date.now()) } : null;
  }
  completeOnOpen(generation: number): boolean {
    const record = this.active();
    if (!record) return true;
    if (record.state !== "approved" || record.generation !== generation || !record.approved_by || !this.ready(record, Date.now())) return false;
    this.storage.sql.exec("UPDATE recovery_test_cases SET state = 'completed' WHERE id = ?", record.id);
    this.audit(record.id, "reopen", null, record.approved_by);
    return true;
  }
}
