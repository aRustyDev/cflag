import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { catalogName, factsName } from "../names";
import type { ReportRunner, AggregateResult } from "../report";
import { ExperimentFacts, fixtureRuns, hashFacts, normalizeFacts } from "./facts";
import type { CaptureResult } from "./facts";
export { ExperimentFacts } from "./facts";

interface Env {
  CATALOG: DurableObjectNamespace<ExperimentCatalog>;
  FACTS: DurableObjectNamespace<ExperimentFacts>;
  REPORT_RUNNER: Service<ReportRunner>;
}

class SmokeStore extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS topology_smoke (id INTEGER PRIMARY KEY, marker TEXT NOT NULL)");
  }

  async writeMarker(marker: string): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO topology_smoke (id, marker) VALUES (1, ?)", marker);
  }

  async readMarker(): Promise<string | null> {
    return this.ctx.storage.sql.exec<{ marker: string }>("SELECT marker FROM topology_smoke WHERE id = 1").toArray()[0]?.marker ?? null;
  }
}

export class ExperimentCatalog extends SmokeStore {}

export class Capture extends WorkerEntrypoint<Env> {
  async append(runId: string, input: unknown): Promise<CaptureResult> {
    const run = fixtureRuns.find((candidate) => candidate.runId === runId);
    if (!run) return { ok: false as const, error: "unknown_run" as const };
    const facts = normalizeFacts(input);
    if (!facts) return { ok: false as const, error: "invalid" as const };
    const events = await hashFacts(facts);
    return await this.env.FACTS.getByName(`facts/${run.project}/${run.environment}/${run.runId}`).append(run, events);
  }

  async aggregateSmoke(runId: string, asOfMs: number, maxSequence: number): Promise<AggregateResult> {
    return await this.env.REPORT_RUNNER.aggregate(runId, asOfMs, maxSequence);
  }

  async writeSmoke(marker: string) {
    await this.env.CATALOG.getByName(catalogName).writeMarker(marker);
    await this.env.FACTS.getByName(factsName).writeMarker(marker);
  }

  async readSmoke() {
    const catalog = await this.env.CATALOG.getByName(catalogName).readMarker();
    const facts = await this.env.FACTS.getByName(factsName).readMarker();
    const report = await this.env.REPORT_RUNNER.readSmoke();
    return { catalogName, factsName, catalog, facts, report };
  }
}
