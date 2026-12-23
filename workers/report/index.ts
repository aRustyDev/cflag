import { WorkerEntrypoint } from "cloudflare:workers";
import type { ExperimentCatalog, ExperimentFacts } from "../api";
import { catalogName, factsName, scopedCatalogName, scopedFactsName } from "../names";
import { fixtureRuns } from "../api/facts";
import { safeCorrelation } from "../api/telemetry";
import type { BinaryAggregateV1 } from "../api/facts";

export type AggregateResult = { ok: true; aggregate: BinaryAggregateV1 } | { ok: false; error: "unknown_run" | "invalid" };

interface Env {
  CATALOG: DurableObjectNamespace<ExperimentCatalog>;
  FACTS: DurableObjectNamespace<ExperimentFacts>;
  CFLAG_PROJECT: string;
  CFLAG_ENVIRONMENT: string;
  CFLAG_POC_FIXTURES: boolean;
  CFLAG_TEST_FAULTS: boolean;
}

async function runJob(env: Env, jobId: string): Promise<void> {
  const startedAt = Date.now();
  const correlation = crypto.randomUUID();
  let outcome: "unclaimed" | "completed" | "stale" | "failed" = "failed";
  try {
  const catalog = env.CATALOG.getByName(scopedCatalogName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
  const job = await catalog.claimReport(jobId, correlation);
  if (!job || !job.leaseToken) { outcome = "unclaimed"; return; }
  const token = job.leaseToken;
  // This marker is synthetic fixture input, never emitted in normal operation.
  if (env.CFLAG_TEST_FAULTS && safeCorrelation(job.testCorrelationMarker)) {
    try { console.log(JSON.stringify({ event: "report_fixture_binding", role: "runner", correlation, marker: safeCorrelation(job.testCorrelationMarker) })); }
    catch { /* Observation must not affect processing. */ }
  }
  try {
    const execute = async () => {
      let watermark = job.watermark;
      if (watermark === null) {
        watermark = await env.FACTS.getByName(scopedFactsName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT, job.runId)).watermark(job.phase === "final");
        if (!await catalog.updateReport(jobId, token, "watermark", watermark, correlation)) { outcome = "stale"; return; }
      }
      const aggregate = await env.FACTS.getByName(scopedFactsName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT, job.runId)).aggregate(job.asOfMs, watermark, correlation);
      const completed = await catalog.updateReport(jobId, token, "complete", aggregate, correlation);
      outcome = completed ? "completed" : "stale";
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([execute(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Report budget exceeded")), 10000); })]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  } catch {
    outcome = "failed";
    await catalog.updateReport(jobId, token, "failure", null, correlation);
  }
  } finally {
    try { console.log(JSON.stringify({ event: "report_attempt", role: "runner", operation: "run", outcome, correlation, duration_ms: Math.max(0, Date.now() - startedAt) })); }
    catch { /* Telemetry must not alter job behavior. */ }
  }
}

export class ReportRunner extends WorkerEntrypoint<Env> {
  async run(jobId: string): Promise<void> { await runJob(this.env, jobId); }
  async aggregate(runId: string, asOfMs: number, maxSequence: number): Promise<AggregateResult> {
    if (!Number.isSafeInteger(asOfMs) || asOfMs < 0 || !Number.isSafeInteger(maxSequence) || maxSequence < 0) return { ok: false as const, error: "invalid" as const };
    const fixture = this.env.CFLAG_POC_FIXTURES ? fixtureRuns.find((candidate) => candidate.runId === runId && candidate.project === this.env.CFLAG_PROJECT && candidate.environment === this.env.CFLAG_ENVIRONMENT) : undefined;
    if (!fixture) return { ok: false, error: "unknown_run" };
    const aggregate = await this.env.FACTS.getByName(scopedFactsName(fixture.project, fixture.environment, fixture.runId)).aggregate(asOfMs, maxSequence);
    return { ok: true as const, aggregate };
  }

  async readSmoke() {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    return {
      catalog: await this.env.CATALOG.getByName(catalogName).readMarker(),
      facts: await this.env.FACTS.getByName(factsName).readMarker(),
    };
  }
}

// The marker supports the existing local topology smoke test.
export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const catalog = env.CATALOG.getByName(scopedCatalogName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    await catalog.enqueueReports(controller.scheduledTime);
    for (const jobId of await catalog.eligibleReports(20)) await runJob(env, jobId);
    if (!env.CFLAG_POC_FIXTURES && !env.CFLAG_TEST_FAULTS) return;
    await env.CATALOG.getByName(catalogName).writeMarker(JSON.stringify({
      cron: controller.cron,
      scheduledTime: controller.scheduledTime,
    }));
  },
} satisfies ExportedHandler<Env>;
