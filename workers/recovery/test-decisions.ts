// Synthetic rehearsals only. Actors and observations supplied here are not authenticated.
const hourMs = 3_600_000;
const actorPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const safeActor = (value: unknown): value is string => typeof value === "string" && actorPattern.test(value);
const safeUuid = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
type Verdict = "matched" | "missing" | "conflict";
export type TestCheckpointEntry = { name: string; bookmark: string };
type CaseRow = { id: string; generation: number; checkpoint_id: string; started_at_ms: number; end_cursor: number; state: string; approved_by: string | null };
type CheckpointRow = { id: string; generation: number; captured_at_ms: number; evidence_cursor: number };
type BuildingRow = { id: string; generation: number; captured_at_ms: number; evidence_cursor: number };

function validManifest(value: unknown): value is TestCheckpointEntry[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) return false;
  const names = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).sort().join(",") !== "bookmark,name" ||
        typeof item.name !== "string" || !actorPattern.test(item.name) || names.has(item.name) ||
        typeof item.bookmark !== "string" || item.bookmark.length < 1 || item.bookmark.length > 512) return false;
    names.add(item.name);
  }
  return true;
}

function validInventory(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 50 &&
    value.every(name => typeof name === "string" && actorPattern.test(name)) && new Set(value).size === value.length;
}

function matchesInventory(manifest: TestCheckpointEntry[], inventory: string[]): boolean {
  const names = new Set(inventory);
  return manifest.length === names.size && manifest.every(entry => names.has(entry.name));
}

export class TestRecoveryDecisions {
  constructor(private storage: DurableObjectStorage) {}
  prepare(): void {
    const sql = this.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_checkpoints (id TEXT PRIMARY KEY, generation INTEGER NOT NULL, captured_at_ms INTEGER NOT NULL, evidence_cursor INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_checkpoint_build (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), id TEXT NOT NULL, generation INTEGER NOT NULL, captured_at_ms INTEGER NOT NULL, evidence_cursor INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_build_inventory (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), names TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_checkpoint_inventory (checkpoint_id TEXT PRIMARY KEY, names TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_case_inventory (case_id TEXT PRIMARY KEY, names TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_checkpoint_manifests (checkpoint_id TEXT PRIMARY KEY, manifest TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_case_manifests (case_id TEXT PRIMARY KEY, manifest TEXT NOT NULL, checkpoint_generation INTEGER NOT NULL, captured_at_ms INTEGER NOT NULL, evidence_cursor INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_cases (id TEXT PRIMARY KEY, generation INTEGER NOT NULL, checkpoint_id TEXT NOT NULL, started_at_ms INTEGER NOT NULL, end_cursor INTEGER NOT NULL, state TEXT NOT NULL, approved_by TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_checks (case_id TEXT NOT NULL, cursor INTEGER NOT NULL, verdict TEXT NOT NULL, loss_accepted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(case_id, cursor))");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_restores (case_id TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL, token TEXT, PRIMARY KEY(case_id, name))");
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_test_restore_undo (case_id TEXT NOT NULL, name TEXT NOT NULL, bookmark TEXT NOT NULL, PRIMARY KEY(case_id, name))");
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
  private checkpointValid(record: CaseRow, now: number): boolean {
    const checkpoint = this.checkpoint(record.checkpoint_id);
    if (!checkpoint || checkpoint.evidence_cursor > record.end_cursor || record.started_at_ms < checkpoint.captured_at_ms || record.started_at_ms - checkpoint.captured_at_ms > hourMs || now < record.started_at_ms || now - record.started_at_ms > hourMs || this.evidenceCursor() !== record.end_cursor) return false;
    const manifest = this.storage.sql.exec<{ manifest: string; expected: string; generation: number; captured_at_ms: number; evidence_cursor: number }>("SELECT m.manifest, e.manifest AS expected, e.checkpoint_generation AS generation, e.captured_at_ms, e.evidence_cursor FROM recovery_test_checkpoint_manifests m JOIN recovery_test_case_manifests e ON e.case_id = ? WHERE m.checkpoint_id = ?", record.id, record.checkpoint_id).toArray()[0];
    const inventory = this.storage.sql.exec<{ names: string; expected: string }>("SELECT i.names, e.names AS expected FROM recovery_test_checkpoint_inventory i JOIN recovery_test_case_inventory e ON e.case_id = ? WHERE i.checkpoint_id = ?", record.id, record.checkpoint_id).toArray()[0];
    const entries = manifest && this.parseManifest(manifest.manifest);
    const names = inventory && this.parseInventory(inventory.names);
    return !!manifest && manifest.manifest === manifest.expected && !!entries && !!inventory && inventory.names === inventory.expected && !!names && matchesInventory(entries, names) && manifest.generation === checkpoint.generation && manifest.captured_at_ms === checkpoint.captured_at_ms && manifest.evidence_cursor === checkpoint.evidence_cursor;
  }
  private evidenceUnchanged(record: CaseRow): boolean {
    const expected = this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM recovery_test_expected WHERE case_id = ?", record.id).one().n;
    const present = this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM recovery_capture_evidence WHERE cursor <= ?", record.end_cursor).one().n;
    if (expected !== present) return false;
    const changed = this.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM recovery_test_expected x
      LEFT JOIN recovery_capture_evidence e ON e.cursor = x.cursor
      WHERE x.case_id = ? AND (e.cursor IS NULL OR e.operation_id != x.operation_id OR e.recorded_at_ms != x.recorded_at_ms OR e.generation != x.generation OR e.context != x.context OR e.sequences != x.sequences)`, record.id).one().n;
    return changed === 0;
  }
  private ready(record: CaseRow, now: number): boolean {
    if (!this.checkpointValid(record, now) || !this.evidenceUnchanged(record)) return false;
    const inventoryRow = this.storage.sql.exec<{ names: string }>("SELECT names FROM recovery_test_case_inventory WHERE case_id = ?", record.id).toArray()[0];
    const inventory = inventoryRow && this.parseInventory(inventoryRow.names);
    if (!inventory) return false;
    const restores = this.storage.sql.exec<{ name: string; state: string; bookmark: string | null }>("SELECT r.name, r.state, u.bookmark FROM recovery_test_restores r LEFT JOIN recovery_test_restore_undo u ON u.case_id = r.case_id AND u.name = r.name WHERE r.case_id = ?", record.id).toArray();
    if (restores.length !== inventory.length || restores.some(row => row.state !== "verified" || !inventory.includes(row.name) || !row.bookmark || row.bookmark.length > 512)) return false;
    const checkpoint = this.checkpoint(record.checkpoint_id)!;
    const incomplete = this.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM recovery_test_expected x
      LEFT JOIN recovery_test_checks c ON c.case_id = x.case_id AND c.cursor = x.cursor
      WHERE x.case_id = ? AND (c.cursor IS NULL OR c.verdict NOT IN ('matched', 'missing') OR (c.verdict = 'missing' AND (x.cursor <= ? OR c.loss_accepted != 1)))`, record.id, checkpoint.evidence_cursor).one().n;
    return incomplete === 0;
  }
  checkpointInProgress(): boolean {
    return this.storage.sql.exec("SELECT singleton FROM recovery_test_checkpoint_build WHERE singleton = 1").toArray().length > 0;
  }
  private parseManifest(value: string): TestCheckpointEntry[] | null {
    try { const parsed: unknown = JSON.parse(value); return validManifest(parsed) ? parsed : null; } catch { return null; }
  }
  private parseInventory(value: string): string[] | null {
    try { const parsed: unknown = JSON.parse(value); return validInventory(parsed) ? parsed : null; } catch { return null; }
  }
  startCheckpoint(generation: number, actor: string, inventory: unknown): { id: string; capturedAtMs: number; evidenceCursor: number } | null {
    if (!safeActor(actor) || !validInventory(inventory) || this.active() || this.checkpointInProgress()) return null;
    const id = crypto.randomUUID(), capturedAtMs = Date.now(), evidenceCursor = this.evidenceCursor();
    this.storage.sql.exec("INSERT INTO recovery_test_checkpoint_build(singleton, id, generation, captured_at_ms, evidence_cursor) VALUES (1, ?, ?, ?, ?)", id, generation, capturedAtMs, evidenceCursor);
    this.storage.sql.exec("INSERT INTO recovery_test_build_inventory(singleton, names) VALUES (1, ?)", JSON.stringify(inventory));
    this.audit(null, "checkpoint-start", null, actor);
    return { id, capturedAtMs, evidenceCursor };
  }
  sealCheckpoint(generation: number, id: string, manifest: unknown, actor: string): boolean {
    if (!safeUuid(id) || !safeActor(actor) || !validManifest(manifest) || this.active()) return false;
    const build = this.storage.sql.exec<BuildingRow>("SELECT id, generation, captured_at_ms, evidence_cursor FROM recovery_test_checkpoint_build WHERE singleton = 1").toArray()[0];
    const now = Date.now();
    const row = this.storage.sql.exec<{ names: string }>("SELECT names FROM recovery_test_build_inventory WHERE singleton = 1").toArray()[0];
    const names = row && this.parseInventory(row.names);
    if (!build || build.id !== id || build.generation !== generation || build.evidence_cursor !== this.evidenceCursor() || now < build.captured_at_ms || now - build.captured_at_ms > hourMs || !names || !matchesInventory(manifest, names)) return false;
    this.storage.sql.exec("INSERT INTO recovery_test_checkpoints(id, generation, captured_at_ms, evidence_cursor) VALUES (?, ?, ?, ?)", id, generation, build.captured_at_ms, build.evidence_cursor);
    this.storage.sql.exec("INSERT INTO recovery_test_checkpoint_manifests(checkpoint_id, manifest) VALUES (?, ?)", id, JSON.stringify(manifest));
    this.storage.sql.exec("INSERT INTO recovery_test_checkpoint_inventory(checkpoint_id, names) VALUES (?, ?)", id, row.names);
    this.storage.sql.exec("DELETE FROM recovery_test_checkpoint_build WHERE singleton = 1");
    this.storage.sql.exec("DELETE FROM recovery_test_build_inventory WHERE singleton = 1");
    this.audit(null, "checkpoint-seal", null, actor);
    return true;
  }
  cancelCheckpoint(generation: number, id: string, actor: string): boolean {
    if (!safeUuid(id) || !safeActor(actor) || this.active()) return false;
    const result = this.storage.sql.exec("DELETE FROM recovery_test_checkpoint_build WHERE singleton = 1 AND id = ? AND generation = ?", id, generation);
    if (!result.rowsWritten) return false;
    this.storage.sql.exec("DELETE FROM recovery_test_build_inventory WHERE singleton = 1");
    this.audit(null, "checkpoint-cancel", null, actor);
    return true;
  }
  begin(generation: number, checkpointId: string, actor: string, holdStartedAtMs: number): { id: string; endCursor: number } | null {
    if (!safeUuid(checkpointId) || !safeActor(actor) || this.active() || this.checkpointInProgress()) return null;
    const checkpoint = this.checkpoint(checkpointId);
    const now = Date.now();
    const manifest = this.storage.sql.exec<{ manifest: string }>("SELECT manifest FROM recovery_test_checkpoint_manifests WHERE checkpoint_id = ?", checkpointId).toArray()[0];
    const inventory = this.storage.sql.exec<{ names: string }>("SELECT names FROM recovery_test_checkpoint_inventory WHERE checkpoint_id = ?", checkpointId).toArray()[0];
    const entries = manifest && this.parseManifest(manifest.manifest), names = inventory && this.parseInventory(inventory.names);
    if (!checkpoint || checkpoint.generation >= generation || !Number.isSafeInteger(holdStartedAtMs) || holdStartedAtMs < checkpoint.captured_at_ms || holdStartedAtMs - checkpoint.captured_at_ms > hourMs || now < holdStartedAtMs || now - holdStartedAtMs > hourMs || !manifest || !entries || !inventory || !names || !matchesInventory(entries, names)) return null;
    const id = crypto.randomUUID(), endCursor = this.evidenceCursor();
    this.storage.sql.exec("INSERT INTO recovery_test_cases(id, generation, checkpoint_id, started_at_ms, end_cursor, state) VALUES (?, ?, ?, ?, ?, 'reconciling')", id, generation, checkpointId, holdStartedAtMs, endCursor);
    this.storage.sql.exec("INSERT INTO recovery_test_case_manifests(case_id, manifest, checkpoint_generation, captured_at_ms, evidence_cursor) VALUES (?, ?, ?, ?, ?)", id, manifest.manifest, checkpoint.generation, checkpoint.captured_at_ms, checkpoint.evidence_cursor);
    this.storage.sql.exec("INSERT INTO recovery_test_case_inventory(case_id, names) VALUES (?, ?)", id, inventory.names);
    for (const name of names) this.storage.sql.exec("INSERT INTO recovery_test_restores(case_id, name, state) VALUES (?, ?, 'pending')", id, name);
    this.storage.sql.exec("INSERT INTO recovery_test_expected(case_id, cursor, operation_id, recorded_at_ms, generation, context, sequences) SELECT ?, cursor, operation_id, recorded_at_ms, generation, context, sequences FROM recovery_capture_evidence WHERE cursor <= ?", id, endCursor);
    this.audit(id, "begin", null, actor);
    return { id, endCursor };
  }
  claimRestore(caseId: string, generation: number, name: string, actor: string): { token: string; bookmark: string } | null {
    if (!safeUuid(caseId) || !safeActor(name) || !safeActor(actor)) return null;
    const manifest = this.recoveryManifest(caseId, generation);
    const entry = manifest?.find(item => item.name === name);
    if (!entry) return null;
    const token = crypto.randomUUID();
    const updated = this.storage.sql.exec("UPDATE recovery_test_restores SET state = 'started', token = ? WHERE case_id = ? AND name = ? AND state = 'pending'", token, caseId, name);
    if (!updated.rowsWritten) return null;
    this.audit(caseId, `restore-start:${name}`, null, actor);
    return { token, bookmark: entry.bookmark };
  }
  markRestoreScheduled(caseId: string, generation: number, name: string, token: string, undo: string, actor: string): boolean {
    if (!safeUuid(caseId) || !safeActor(name) || !safeUuid(token) || typeof undo !== "string" || undo.length < 1 || undo.length > 512 || !safeActor(actor) || !this.recoveryManifest(caseId, generation)) return false;
    const updated = this.storage.sql.exec("UPDATE recovery_test_restores SET state = 'scheduled' WHERE case_id = ? AND name = ? AND token = ? AND state = 'started'", caseId, name, token);
    if (!updated.rowsWritten) return false;
    this.storage.sql.exec("INSERT INTO recovery_test_restore_undo(case_id, name, bookmark) VALUES (?, ?, ?)", caseId, name, undo);
    this.audit(caseId, `restore-scheduled:${name}`, null, actor);
    return true;
  }
  restoreScheduled(caseId: string, generation: number, name: string): boolean {
    return safeUuid(caseId) && safeActor(name) && !!this.recoveryManifest(caseId, generation) &&
      this.storage.sql.exec("SELECT r.name FROM recovery_test_restores r JOIN recovery_test_restore_undo u ON u.case_id = r.case_id AND u.name = r.name WHERE r.case_id = ? AND r.name = ? AND r.state = 'scheduled' AND length(u.bookmark) BETWEEN 1 AND 512", caseId, name).toArray().length === 1;
  }
  restoreUndo(caseId: string, generation: number, name: string): string | null {
    if (!safeUuid(caseId) || !safeActor(name) || !this.recoveryManifest(caseId, generation)) return null;
    const row = this.storage.sql.exec<{ bookmark: string }>("SELECT u.bookmark FROM recovery_test_restore_undo u JOIN recovery_test_restores r ON r.case_id = u.case_id AND r.name = u.name WHERE r.case_id = ? AND r.name = ? AND r.state IN ('scheduled', 'verified')", caseId, name).toArray()[0];
    return row && row.bookmark.length >= 1 && row.bookmark.length <= 512 ? row.bookmark : null;
  }
  verifyRestore(caseId: string, generation: number, name: string, actor: string): boolean {
    if (!safeActor(actor) || !this.restoreScheduled(caseId, generation, name)) return false;
    const updated = this.storage.sql.exec("UPDATE recovery_test_restores SET state = 'verified' WHERE case_id = ? AND name = ? AND state = 'scheduled'", caseId, name);
    if (!updated.rowsWritten) return false;
    this.audit(caseId, `restore-verified:${name}`, null, actor);
    return true;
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
  status(caseId: string): { state: string; generation: number; endCursor: number; startedAtMs: number; ready: boolean } | null {
    const record = this.case(caseId);
    return record ? { state: record.state, generation: record.generation, endCursor: record.end_cursor, startedAtMs: record.started_at_ms, ready: this.ready(record, Date.now()) } : null;
  }
  recoveryManifest(caseId: string, generation: number): TestCheckpointEntry[] | null {
    if (!safeUuid(caseId)) return null;
    const record = this.case(caseId);
    if (!record || record.state !== "reconciling" || record.generation !== generation || !this.checkpointValid(record, Date.now()) || !this.evidenceUnchanged(record)) return null;
    const row = this.storage.sql.exec<{ manifest: string; expected: string }>("SELECT m.manifest, e.manifest AS expected FROM recovery_test_checkpoint_manifests m JOIN recovery_test_case_manifests e ON e.case_id = ? WHERE m.checkpoint_id = ?", caseId, record.checkpoint_id).toArray()[0];
    return row && row.manifest === row.expected ? this.parseManifest(row.manifest) : null;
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
