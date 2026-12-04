import type { DraftRun } from "./admin";
import type { BinaryAggregateV1 } from "./facts";
import { ENGINE_VERSION, LEGACY_ENGINE_VERSION, engineVersionOrder, makeSnapshot, type ReportSnapshot } from "../report/results";

export interface ReportJob {
  jobId: string;
  runId: string;
  revision: number;
  trigger: "manual" | "cron";
  requestedAtMs: number;
  phase: "interim" | "final";
  asOfMs: number;
  watermark: number | null;
  state: "pending" | "running" | "complete" | "failed";
  attempts: number;
  leaseToken: string | null;
  leaseUntilMs: number;
  retryAtMs: number;
  error: string | null;
  aggregate: BinaryAggregateV1 | null;
  snapshotId?: string;
}

function createJob(run: DraftRun, trigger: ReportJob["trigger"], time: number): ReportJob {
  return { jobId: crypto.randomUUID(), runId: run.runId, revision: run.revision, trigger,
    requestedAtMs: time, phase: time >= run.finalizeAtMs ? "final" : "interim",
    asOfMs: Math.min(time, run.outcomesEndAtMs), watermark: null, state: "pending",
    attempts: 0, leaseToken: null, leaseUntilMs: 0, retryAtMs: 0, error: null, aggregate: null };
}

const SNAPSHOT_MIGRATION = "snapshots-v1";
const MIGRATION_BATCH_SIZE = 50;

function shouldAdvance(snapshot: ReportSnapshot, current: ReportSnapshot | null): boolean {
  if (!current) return true;
  if (snapshot.phase !== current.phase) return snapshot.phase === "final";
  if (snapshot.asOfMs !== current.asOfMs) return snapshot.asOfMs > current.asOfMs;
  if (snapshot.factWatermark !== current.factWatermark) return snapshot.factWatermark > current.factWatermark;
  return engineVersionOrder(snapshot.engineVersion) > engineVersionOrder(current.engineVersion);
}

export class Jobs {
  constructor(private storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }
  private read(id: string): ReportJob | null {
    const row = this.sql.exec<{ record: string }>("SELECT record FROM report_jobs WHERE id = ?", id).toArray()[0];
    return row ? JSON.parse(row.record) as ReportJob : null;
  }
  private save(job: ReportJob) { this.sql.exec("UPDATE report_jobs SET record = ? WHERE id = ?", JSON.stringify(job), job.jobId); }
  get(id: string) {
    return this.storage.transactionSync(() => {
      const job = this.read(id);
      if (job) this.backfillSnapshot(job);
      return job;
    });
  }
  latest(runId: string): ReportSnapshot | null {
    const row = this.sql.exec<{ record: string }>(
      "SELECT s.record FROM report_latest l JOIN report_snapshots s ON s.id = l.snapshot_id WHERE l.run_id = ?", runId
    ).toArray()[0];
    return row ? JSON.parse(row.record) as ReportSnapshot : null;
  }
  private saveSnapshot(job: ReportJob, aggregate: BinaryAggregateV1, engineVersion = ENGINE_VERSION): string {
    if (job.watermark === null) throw new Error("Missing report watermark");
    const row = this.sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", job.runId).one();
    const run = JSON.parse(row.record) as DraftRun;
    if (run.revision !== job.revision) throw new Error("Report policy revision mismatch");
    const identity = JSON.stringify([job.runId, job.revision, engineVersion, job.phase, job.asOfMs, job.watermark]);
    const prior = this.sql.exec<{ id: string; record: string }>("SELECT id, record FROM report_snapshots WHERE identity = ?", identity).toArray()[0];
    const snapshot = makeSnapshot(job, run, aggregate, prior?.id ?? crypto.randomUUID(), engineVersion);
    if (prior && JSON.stringify(JSON.parse(prior.record)) !== JSON.stringify(snapshot)) throw new Error("Conflicting snapshot inputs");
    if (!prior) this.sql.exec("INSERT INTO report_snapshots(id, identity, record) VALUES (?, ?, ?)", snapshot.snapshotId, identity, JSON.stringify(snapshot));
    if (shouldAdvance(snapshot, this.latest(job.runId))) {
      this.sql.exec("INSERT INTO report_latest(run_id, snapshot_id) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET snapshot_id = excluded.snapshot_id", job.runId, snapshot.snapshotId);
    }
    return snapshot.snapshotId;
  }
  private backfillSnapshot(job: ReportJob) {
    if (job.state !== "complete" || !job.aggregate || job.watermark === null || job.snapshotId) return;
    job.snapshotId = this.saveSnapshot(job, job.aggregate, LEGACY_ENGINE_VERSION);
    this.save(job);
  }
  migrationPending(): boolean {
    return !this.sql.exec("SELECT name FROM report_migrations WHERE name = ?", SNAPSHOT_MIGRATION).toArray().length;
  }
  private finishMigration() {
    this.sql.exec("INSERT INTO report_migrations(name) VALUES (?)", SNAPSHOT_MIGRATION);
    this.sql.exec("DELETE FROM report_migration_progress WHERE name = ?", SNAPSHOT_MIGRATION);
  }
  prepareMigration(): boolean {
    if (!this.migrationPending()) return false;
    if (this.sql.exec("SELECT id FROM report_jobs LIMIT 1").toArray().length) return true;
    this.finishMigration();
    return false;
  }
  migrateLegacyBatch(): boolean {
    return this.storage.transactionSync(() => {
      if (!this.migrationPending()) return false;
      const progress = this.sql.exec<{ last_id: string }>(
        "SELECT last_id FROM report_migration_progress WHERE name = ?", SNAPSHOT_MIGRATION
      ).toArray()[0];
      const rows = this.sql.exec<{ id: string; record: string }>(
        "SELECT id, record FROM report_jobs WHERE id > ? ORDER BY id LIMIT ?",
        progress?.last_id ?? "", MIGRATION_BATCH_SIZE
      ).toArray();
      for (const row of rows) this.backfillSnapshot(JSON.parse(row.record) as ReportJob);
      if (rows.length < MIGRATION_BATCH_SIZE) {
        this.finishMigration();
        return false;
      }
      this.sql.exec(
        "INSERT INTO report_migration_progress(name, last_id) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET last_id = excluded.last_id",
        SNAPSHOT_MIGRATION, rows[rows.length - 1].id
      );
      return true;
    });
  }
  submit(runId: string, actor: string, key: string) {
    return this.storage.transactionSync(() => {
      const digest = JSON.stringify([runId, {}]);
      if (!this.sql.exec("SELECT id FROM runs WHERE id = ?", runId).toArray().length) return { status: 404, job: null };
      const prior = this.sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'report-job' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === digest ? { status: 202, job: this.read(JSON.parse(prior.response) as string) } : { status: 409, job: null };
      const row = this.sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404, job: null };
      const run = JSON.parse(row.record) as DraftRun;
      if (run.publicationState !== "confirmed" || !run.ledgerInitialized) return { status: 409, job: null };
      const job = createJob(run, "manual", Date.now());
      this.sql.exec("INSERT INTO report_jobs(id, dedupe_key, record) VALUES (?, NULL, ?)", job.jobId, JSON.stringify(job));
      this.sql.exec("INSERT INTO admin_audit(run_id, actor, request_key, revision, action, at_ms) VALUES (?, ?, ?, ?, ?, ?)", runId, actor, key, run.revision, "report-job", Date.now());
      this.sql.exec("INSERT INTO api_idempotency(actor, action, request_key, digest, response) VALUES (?, 'report-job', ?, ?, ?)", actor, key, digest, JSON.stringify(job.jobId));
      return { status: 202, job };
    });
  }
  enqueueCron(time: number) {
    return this.storage.transactionSync(() => {
      const slot = Math.floor(time / 900000) * 900000;
      const rows = this.sql.exec<{ record: string }>("SELECT record FROM runs").toArray();
      for (const row of rows) {
        const run = JSON.parse(row.record) as DraftRun;
        if (run.publicationState !== "confirmed" || !run.ledgerInitialized || slot < run.startsAtMs) continue;
        const key = slot >= run.finalizeAtMs ? `final/${run.runId}/${run.revision}` : `slot/${run.runId}/${run.revision}/${slot}`;
        const job = createJob(run, "cron", slot);
        this.sql.exec("INSERT OR IGNORE INTO report_jobs(id, dedupe_key, record) VALUES (?, ?, ?)", job.jobId, key, JSON.stringify(job));
      }
    });
  }
  eligible(limit: number): string[] {
    const now = Date.now();
    return this.sql.exec<{ id: string }>(`SELECT id FROM report_jobs
      WHERE (json_extract(record, '$.state') = 'pending' AND json_extract(record, '$.retryAtMs') <= ?)
         OR (json_extract(record, '$.state') = 'running' AND json_extract(record, '$.leaseUntilMs') <= ?)
      ORDER BY rowid LIMIT ?`, now, now, limit).toArray().map(row => row.id);
  }
  claim(id: string): ReportJob | null {
    return this.storage.transactionSync(() => {
      const job = this.read(id);
      const now = Date.now();
      if (!job || job.state === "complete" || job.state === "failed" || (job.state === "running" && job.leaseUntilMs > now) || (job.state === "pending" && job.retryAtMs > now)) return null;
      if (job.attempts >= 3) { job.state = "failed"; job.error = "attempts_exhausted"; job.leaseToken = null; this.save(job); return null; }
      job.state = "running";
      job.attempts++;
      job.leaseToken = crypto.randomUUID();
      job.leaseUntilMs = now + 120000;
      this.save(job);
      return job;
    });
  }
  update(id: string, token: string, action: "watermark" | "complete" | "failure", value: number | BinaryAggregateV1 | null) {
    return this.storage.transactionSync(() => {
      const job = this.read(id);
      if (!job || job.state !== "running" || job.leaseToken !== token || job.leaseUntilMs <= Date.now()) return false;
      if (action === "watermark") {
        if (typeof value !== "number" || (job.watermark !== null && job.watermark !== value)) return false;
        job.watermark = value;
      } else if (action === "complete") {
        if (job.watermark === null || !value || typeof value === "number") return false;
        job.snapshotId = this.saveSnapshot(job, value);
        job.aggregate = value;
        job.state = "complete";
        job.leaseToken = null;
      } else {
        job.state = job.attempts >= 3 ? "failed" : "pending";
        job.error = "report_unavailable";
        job.retryAtMs = Date.now() + (job.attempts === 1 ? 30000 : 60000);
        job.leaseToken = null;
      }
      this.save(job);
      return true;
    });
  }
}
