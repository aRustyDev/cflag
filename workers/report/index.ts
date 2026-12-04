import { WorkerEntrypoint } from "cloudflare:workers";
import type { ExperimentCatalog, ExperimentFacts } from "../api";
import { catalogName, factsName, scopedCatalogName, scopedFactsName, scopeName } from "../names";
import { fixtureRuns } from "../api/facts";
import type { BinaryAggregateV1 } from "../api/facts";
import { emitDiagnostic } from "../../packages/diagnostics";
import { runWithBudget } from "../../packages/report-budget";
import { withAdmission } from "../../packages/recovery-admission";
import { productionReleaseHeld } from "../../packages/release-hold";
import type { AdmissionContext, AdmissionLease } from "../../packages/recovery-admission";
import type { RecoveryAdmission } from "../recovery/admission";

export type AggregateResult = { ok: true; aggregate: BinaryAggregateV1 } | { ok: false; error: "unknown_run" | "invalid" };

interface Env {
  CFLAG_REPORT_LAG_MS: number;
  CATALOG: DurableObjectNamespace<ExperimentCatalog>;
  FACTS: DurableObjectNamespace<ExperimentFacts>;
  CFLAG_PROJECT: string;
  CFLAG_ENVIRONMENT: string;
  CFLAG_POC_FIXTURES: boolean;
  CFLAG_TEST_FAULTS: boolean;
  CFLAG_RECOVERY_TEST_GATE?: boolean;
  CFLAG_PRODUCTION_RELEASE_HOLD?: boolean;
  RECOVERY_GATE?: DurableObjectNamespace<RecoveryAdmission>;
}

// A known result requires a settled RPC chain and an acknowledged completion.
// All rejected calls, expired deadlines and unconfirmed writes remain held.
async function runJob(env: Env, jobId: string, unclaimedIsUncertain = false): Promise<boolean> {
  const catalog = env.CATALOG.getByName(scopedCatalogName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
  const job = await catalog.claimReport(jobId);
  // A null claim may mean that a different worker is still executing this job.
  // A recovery reservation must not treat that ambiguity as a settled outcome.
  if (!job) return !unclaimedIsUncertain;
  if (!job.leaseToken) return false;
  const token = job.leaseToken;
  const startedAt = Date.now();
  const scope = { project: env.CFLAG_PROJECT, environment: env.CFLAG_ENVIRONMENT, runId: job.runId, policyRevision: job.revision };
  const queueLagMs = Math.max(0, startedAt - job.requestedAtMs);
  if (queueLagMs > env.CFLAG_REPORT_LAG_MS) emitDiagnostic({ event: "report_lag", scope, jobId, trigger: job.trigger, phase: job.phase, queueLagMs, attempt: job.attempts });
  let completedWork = false;
  const execute = async () => {
    let watermark = job.watermark;
    if (watermark === null) {
      watermark = await env.FACTS.getByName(scopedFactsName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT, job.runId)).watermark(job.phase === "final");
      if (!await catalog.updateReport(jobId, token, "watermark", watermark)) return;
    }
    const aggregate = await env.FACTS.getByName(scopedFactsName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT, job.runId)).aggregate(job.asOfMs, watermark);
    const completed = await catalog.updateReport(jobId, token, "complete", aggregate);
    completedWork = completed;
    if (completed) emitDiagnostic({ event: "report_completed", scope, jobId, trigger: job.trigger, phase: job.phase, durationMs: Date.now() - startedAt, queueLagMs, watermark });
  };
  const outcome = await runWithBudget(execute, 10000, async () => {
    emitDiagnostic({ event: "report_failed", scope, jobId, trigger: job.trigger, phase: job.phase, attempt: job.attempts, durationMs: Date.now() - startedAt, queueLagMs });
    await catalog.updateReport(jobId, token, "failure", null);
  });
  return outcome.work === "fulfilled" && !outcome.timedOut && completedWork;
}

async function admitted(env: Env, work: (lease?: AdmissionLease, gate?: DurableObjectStub<RecoveryAdmission>) => Promise<boolean>, context?: AdmissionContext): Promise<void> {
  if (!env.CFLAG_RECOVERY_TEST_GATE) { await work(); return; }
  if (!env.RECOVERY_GATE) throw new Error("Recovery admission unavailable");
  const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
  const result = await withAdmission(gate, "report", lease => work(lease, gate), known => known, context);
  if (!result.admitted) throw new Error("Recovery hold");
  if (result.retained) throw new Error("Recovery report result uncertain");
}

export class ReportRunner extends WorkerEntrypoint<Env> {
  async runReserved(jobId: string, id: string, generation: number): Promise<void> {
    if (!this.env.CFLAG_TEST_FAULTS || !this.env.CFLAG_RECOVERY_TEST_GATE || this.env.CFLAG_ENVIRONMENT !== "local" || !this.env.RECOVERY_GATE) throw new Error("Recovery test unavailable");
    const gate = this.env.RECOVERY_GATE.getByName("recovery/" + scopeName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT));
    if (!await gate.testClaimReservedReport(id, generation, jobId)) throw new Error("Recovery report reservation unavailable");
    if (!await runJob(this.env, jobId, true)) throw new Error("Recovery report result uncertain");
    if (!await gate.testCompleteReservedReport(id, generation, jobId)) throw new Error("Recovery report reservation was not released");
  }
  async run(jobId: string): Promise<void> {
    if (productionReleaseHeld(this.env)) throw new Error("Production release hold");
    const context = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId) ? { type: "report-job" as const, jobId } : undefined;
    await admitted(this.env, () => runJob(this.env, jobId, !!this.env.CFLAG_RECOVERY_TEST_GATE), context);
  }
  async aggregate(runId: string, asOfMs: number, maxSequence: number): Promise<AggregateResult> {
    if (productionReleaseHeld(this.env)) throw new Error("Production release hold");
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
    if (productionReleaseHeld(env)) throw new Error("Production release hold");
    const context = Number.isSafeInteger(controller.scheduledTime) && controller.scheduledTime >= 0 ? { type: "report-schedule" as const, scheduledAtMs: controller.scheduledTime } : undefined;
    await admitted(env, async (lease, gate) => {
      const startedAt = Date.now();
      const catalog = env.CATALOG.getByName(scopedCatalogName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
      await catalog.enqueueReports(controller.scheduledTime);
      for (const jobId of await catalog.eligibleReports(20)) {
        if (env.CFLAG_RECOVERY_TEST_GATE && (!lease || !gate || !await gate.selectScheduledJob(lease.id, jobId))) throw new Error("Recovery report context unavailable");
        const known = await runJob(env, jobId, !!env.CFLAG_RECOVERY_TEST_GATE);
        if (env.CFLAG_RECOVERY_TEST_GATE && !known) return false;
      }
      emitDiagnostic({ event: "report_scheduler_tick", scope: { project: env.CFLAG_PROJECT, environment: env.CFLAG_ENVIRONMENT, runId: "", policyRevision: 0 }, durationMs: Date.now() - startedAt });
      if (!env.CFLAG_POC_FIXTURES && !env.CFLAG_TEST_FAULTS) return true;
      await env.CATALOG.getByName(catalogName).writeMarker(JSON.stringify({
        cron: controller.cron,
        scheduledTime: controller.scheduledTime,
      }));
      return true;
    }, context);
  },
} satisfies ExportedHandler<Env>;
