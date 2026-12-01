import type { DraftRun } from "./admin";
import type { BinaryAggregateV1 } from "./facts";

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
}

function createJob(run: DraftRun, trigger: ReportJob["trigger"], time: number): ReportJob {
  return { jobId: crypto.randomUUID(), runId: run.runId, revision: run.revision, trigger,
    requestedAtMs: time, phase: time >= run.finalizeAtMs ? "final" : "interim",
    asOfMs: Math.min(time, run.outcomesEndAtMs), watermark: null, state: "pending",
    attempts: 0, leaseToken: null, leaseUntilMs: 0, retryAtMs: 0, error: null, aggregate: null };
}

export class Jobs {
  constructor(private storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }
  private read(id: string): ReportJob | null {
    const row = this.sql.exec<{ record: string }>("SELECT record FROM report_jobs WHERE id = ?", id).toArray()[0];
    return row ? JSON.parse(row.record) as ReportJob : null;
  }
  private save(job: ReportJob) { this.sql.exec("UPDATE report_jobs SET record = ? WHERE id = ?", JSON.stringify(job), job.jobId); }
  get(id: string) { return this.read(id); }
  submit(runId: string, actor: string, key: string) {
    return this.storage.transactionSync(() => {
      const digest = JSON.stringify([runId, {}]);
      const prior = this.sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'report-job' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === digest ? { status: 202, job: this.read(JSON.parse(prior.response) as string) } : { status: 409, job: null };
      const row = this.sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404, job: null };
      const run = JSON.parse(row.record) as DraftRun;
      if (run.publicationState !== "confirmed" || !run.ledgerInitialized) return { status: 409, job: null };
      const job = createJob(run, "manual", Date.now());
      this.sql.exec("INSERT INTO report_jobs(id, dedupe_key, record) VALUES (?, NULL, ?)", job.jobId, JSON.stringify(job));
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
