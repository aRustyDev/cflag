import { retentionDecision } from "../../packages/retention";
import type { DraftRun } from "./admin";

type Authorize = (actor: string, role: string) => boolean;
type Verification = { snapshot_id: string; verified_at: number; actor: string };
type Intent = { record: string; snapshot_id: string; verified_at: number; actor: string; started_at: number };

/** Catalog-local half of the retirement protocol. Cross-object work is resumed from the durable intent. */
export class Retention {
  constructor(private storage: DurableObjectStorage, private authorized: Authorize) {}
  static prepare(storage: DurableObjectStorage) {
    const sql = storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS retention_verifications (run_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL, verified_at INTEGER NOT NULL, actor TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS retention_intents (run_id TEXT PRIMARY KEY, flag_key TEXT NOT NULL UNIQUE, record TEXT NOT NULL, snapshot_id TEXT NOT NULL, verified_at INTEGER NOT NULL, actor TEXT NOT NULL, started_at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS retention_tombstones (run_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL, verified_at INTEGER NOT NULL, retired_at INTEGER NOT NULL, actor TEXT NOT NULL)");
  }

  status(actor: string, runId: string) {
    if (!this.authorized(actor, "admin") || actor.startsWith("service:")) return { status: 403 };
    const sql = this.storage.sql;
    const done = sql.exec<{ snapshot_id: string; verified_at: number; retired_at: number; actor: string }>("SELECT snapshot_id,verified_at,retired_at,actor FROM retention_tombstones WHERE run_id = ?", runId).toArray()[0];
    if (done) return { status: 200, state: "retired", runId, snapshotId: done.snapshot_id, verifiedAtMs: done.verified_at, retiredAtMs: done.retired_at, actor: done.actor };
    const intent = sql.exec<{ started_at: number }>("SELECT started_at FROM retention_intents WHERE run_id = ?", runId).toArray()[0];
    return intent ? { status: 200, state: "retiring", runId, startedAtMs: intent.started_at } : { status: 404 };
  }

  verify(actor: string, runId: string, snapshotId: string) {
    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      if (!this.authorized(actor, "admin") || actor.startsWith("service:")) return { status: 403 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404 };
      const run = JSON.parse(row.record) as DraftRun;
      const snap = sql.exec<{ record: string }>("SELECT s.record FROM report_latest l JOIN report_snapshots s ON s.id = l.snapshot_id WHERE l.run_id = ? AND s.id = ?", runId, snapshotId).toArray()[0];
      if (!snap || Date.now() < run.finalizeAtMs || run.publicationState !== "confirmed") return { status: 409 };
      const snapshot = JSON.parse(snap.record) as { runId: string; policyRevision: number; phase: string };
      if (snapshot.runId !== runId || snapshot.policyRevision !== run.revision || snapshot.phase !== "final") return { status: 409 };
      const previous = sql.exec<Verification>("SELECT snapshot_id, verified_at, actor FROM retention_verifications WHERE run_id = ?", runId).toArray()[0];
      if (previous?.snapshot_id === snapshotId) return { status: 200, verifiedAtMs: previous.verified_at };
      const now = Date.now();
      sql.exec("INSERT INTO retention_verifications(run_id,snapshot_id,verified_at,actor) VALUES (?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET snapshot_id=excluded.snapshot_id,verified_at=excluded.verified_at,actor=excluded.actor", runId, snapshotId, now, actor);
      return { status: 200, verifiedAtMs: now };
    });
  }

  begin(actor: string, runId: string, attest: boolean) {
    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      if (!this.authorized(actor, "admin") || actor.startsWith("service:")) return { status: 403 };
      const done = sql.exec("SELECT run_id FROM retention_tombstones WHERE run_id = ?", runId).toArray()[0];
      if (done) return { status: 200, completed: true };
      const existing = sql.exec<Intent>("SELECT record,snapshot_id,verified_at,actor,started_at FROM retention_intents WHERE run_id = ?", runId).toArray()[0];
      if (existing) return { status: 202, run: JSON.parse(existing.record) as DraftRun };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404 };
      const run = JSON.parse(row.record) as DraftRun;
      const verification = sql.exec<Verification>("SELECT snapshot_id,verified_at,actor FROM retention_verifications WHERE run_id = ?", runId).toArray()[0];
      const latest = sql.exec<{ snapshot_id: string; record: string }>("SELECT l.snapshot_id,s.record FROM report_latest l JOIN report_snapshots s ON s.id = l.snapshot_id WHERE l.run_id = ?", runId).toArray()[0];
      const snapshot = latest ? JSON.parse(latest.record) as { phase: "interim" | "final"; runId: string; policyRevision: number } : null;
      const pendingJobs = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM report_jobs WHERE json_extract(record,'$.runId') = ? AND json_extract(record,'$.state') IN ('pending','running')", runId).one().n;
      const pendingMigration = !sql.exec("SELECT name FROM report_migrations WHERE name = 'snapshots-v1'").toArray().length;
      const decision = retentionDecision({ nowMs: Date.now(), finalizesAtMs: run.finalizeAtMs,
        finalVerifiedAtMs: verification?.verified_at ?? null, verifiedSnapshotId: verification?.snapshot_id ?? null,
        latestSnapshotId: latest?.snapshot_id ?? null, latestSnapshotPhase: snapshot?.phase ?? null, pendingJobs: pendingJobs + Number(pendingMigration),
        unresolvedPublication: run.publicationState !== "confirmed" || !run.confirmedPolicy || !!snapshot && (snapshot.runId !== runId || snapshot.policyRevision !== run.revision),
        unresolvedLifecycle: sql.exec("SELECT run_id FROM control_intents WHERE run_id = ?", runId).toArray().length > 0,
        unresolvedReplayOrReview: !attest, unresolvedExports: !attest, unassignedOperations: 0 });
      if (!decision.eligible) return { status: 409, reason: decision.reason };
      const now = Date.now();
      sql.exec("INSERT INTO retention_intents(run_id,flag_key,record,snapshot_id,verified_at,actor,started_at) VALUES (?,?,?,?,?,?,?)", runId, run.flagKey, row.record, verification!.snapshot_id, verification!.verified_at, actor, now);
      // Removing the run atomically prevents new capture, reports, publications and lifecycle actions.
      sql.exec("DELETE FROM runs WHERE id = ?", runId);
      return { status: 202, run };
    });
  }

  finish(actor: string, runId: string) {
    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      if (!this.authorized(actor, "admin") || actor.startsWith("service:")) return { status: 403 };
      if (sql.exec("SELECT run_id FROM retention_tombstones WHERE run_id = ?", runId).toArray().length) return { status: 200 };
      const intent = sql.exec<Intent>("SELECT record,snapshot_id,verified_at,actor,started_at FROM retention_intents WHERE run_id = ?", runId).toArray()[0];
      if (!intent) return { status: 404 };
      // Idempotency responses may contain full run or approval/job IDs. Match only this run's records.
      sql.exec("DELETE FROM api_idempotency WHERE (CASE WHEN json_valid(response) THEN json_extract(response,'$.runId') END) = ?", runId);
      sql.exec("DELETE FROM api_idempotency WHERE action = 'report-job' AND response IN (SELECT json_quote(id) FROM report_jobs WHERE json_extract(record,'$.runId') = ?)", runId);
      for (const table of ["publish_approvals", "lifecycle_approvals", "control_approvals"]) sql.exec(`DELETE FROM api_idempotency WHERE action IN ('approve-publish','approve-close','approve-control') AND response IN (SELECT id FROM ${table} WHERE run_id = ?)`, runId);
      for (const table of ["publish_intents", "publish_audit", "admin_audit", "publish_approvals", "lifecycle_approvals", "control_approvals", "control_history"]) sql.exec(`DELETE FROM ${table} WHERE run_id = ?`, runId);
      sql.exec("DELETE FROM authority_audit WHERE subject = ? AND action IN ('approve-publish','execute-publish','approve-close','execute-close','approve-control','execute-control','reauthorize-control','expire-resume')", runId);
      sql.exec("DELETE FROM report_latest WHERE run_id = ?", runId);
      sql.exec("DELETE FROM report_snapshots WHERE json_extract(record,'$.runId') = ?", runId);
      sql.exec("DELETE FROM report_jobs WHERE json_extract(record,'$.runId') = ?", runId);
      sql.exec("DELETE FROM retention_verifications WHERE run_id = ?", runId);
      sql.exec("INSERT INTO retention_tombstones(run_id,snapshot_id,verified_at,retired_at,actor) VALUES (?,?,?,?,?)", runId, intent.snapshot_id, intent.verified_at, Date.now(), actor);
      sql.exec("DELETE FROM retention_intents WHERE run_id = ?", runId);
      return { status: 200 };
    });
  }
}
