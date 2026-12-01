import { WorkerEntrypoint } from "cloudflare:workers";
import type { ExperimentCatalog, ExperimentFacts } from "../api";
import { catalogName, factsName } from "../names";
import { fixtureRuns } from "../api/facts";
import type { BinaryAggregateV1 } from "../api/facts";

export type AggregateResult = { ok: true; aggregate: BinaryAggregateV1 } | { ok: false; error: "unknown_run" | "invalid" };

interface Env {
  CATALOG: DurableObjectNamespace<ExperimentCatalog>;
  FACTS: DurableObjectNamespace<ExperimentFacts>;
}

export class ReportRunner extends WorkerEntrypoint<Env> {
  async aggregate(runId: string, asOfMs: number, maxSequence: number): Promise<AggregateResult> {
    const run = fixtureRuns.find((candidate) => candidate.runId === runId);
    if (!run) return { ok: false as const, error: "unknown_run" as const };
    if (!Number.isSafeInteger(asOfMs) || asOfMs < 0 || !Number.isSafeInteger(maxSequence) || maxSequence < 0) return { ok: false as const, error: "invalid" as const };
    const aggregate = await this.env.FACTS.getByName(`facts/${run.project}/${run.environment}/${run.runId}`).aggregate(asOfMs, maxSequence);
    return { ok: true as const, aggregate };
  }

  async readSmoke() {
    return {
      catalog: await this.env.CATALOG.getByName(catalogName).readMarker(),
      facts: await this.env.FACTS.getByName(factsName).readMarker(),
    };
  }
}

// Local topology evidence. Durable report scheduling is implemented separately.
export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await env.CATALOG.getByName(catalogName).writeMarker(JSON.stringify({
      cron: controller.cron,
      scheduledTime: controller.scheduledTime,
    }));
  },
} satisfies ExportedHandler<Env>;
