import { handleAdmin, type AdminEnv, type DraftRun } from "./admin";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { catalogName, factsName } from "../names";
import type { ReportRunner, AggregateResult } from "../report";
import { ExperimentFacts, fixtureRuns, hashFacts, normalizeFacts } from "./facts";
import type { CaptureResult } from "./facts";
export { ExperimentFacts } from "./facts";

type Reservation = { ok: true; record: string; completed: boolean } | { ok: false };
type StoredOperation = { record: string; completed: number };

interface Env extends AdminEnv {
  CFLAG_TEST_FAULTS: boolean;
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

export class ExperimentCatalog extends SmokeStore {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, flag_key TEXT NOT NULL UNIQUE, record TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS api_idempotency (actor TEXT NOT NULL, action TEXT NOT NULL, request_key TEXT NOT NULL, digest TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(actor, action, request_key))");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS fixture_operations (operation_id TEXT PRIMARY KEY, input_digest TEXT NOT NULL, record TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0)");
  }
  async createDraft(actor: string, key: string, digest: string, run: DraftRun): Promise<{ status: number; run?: DraftRun }> {
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'create-draft' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === digest ? { status: 201, run: JSON.parse(prior.response) as DraftRun } : { status: 409 };
      if (sql.exec("SELECT id FROM runs WHERE flag_key = ?", run.flagKey).toArray().length) return { status: 409 };
      const response = JSON.stringify(run);
      sql.exec("INSERT INTO runs (id, flag_key, record) VALUES (?, ?, ?)", run.runId, run.flagKey, response);
      sql.exec("INSERT INTO api_idempotency (actor, action, request_key, digest, response) VALUES (?, 'create-draft', ?, ?, ?)", actor, key, digest, response);
      return { status: 201, run };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async getDraft(runId: string): Promise<DraftRun | null> {
    const row = this.ctx.storage.sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
    return row ? JSON.parse(row.record) as DraftRun : null;
  }

  async reserveOperation(operationId: string, inputDigest: string, record: string): Promise<Reservation> {
    const result = this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql.exec<{ input_digest: string; record: string; completed: number }>("SELECT input_digest, record, completed FROM fixture_operations WHERE operation_id = ?", operationId).toArray()[0];
      if (existing) return existing.input_digest === inputDigest ? { ok: true as const, record: existing.record, completed: existing.completed === 1 } : { ok: false as const };
      this.ctx.storage.sql.exec("INSERT INTO fixture_operations (operation_id, input_digest, record) VALUES (?, ?, ?)", operationId, inputDigest, record);
      return { ok: true as const, record, completed: false };
    });
    await this.ctx.storage.sync();
    return result;
  }
  async getOperation(operationId: string): Promise<StoredOperation | null> {
    return this.ctx.storage.sql.exec<{ record: string; completed: number }>("SELECT record, completed FROM fixture_operations WHERE operation_id = ?", operationId).toArray()[0] ?? null;
  }
  async completeOperation(operationId: string) {
    this.ctx.storage.sql.exec("UPDATE fixture_operations SET completed = 1 WHERE operation_id = ?", operationId);
    await this.ctx.storage.sync();
  }
}

export class Capture extends WorkerEntrypoint<Env> {
  async append(runId: string, input: unknown, interruptBeforeCommit = false): Promise<CaptureResult> {
    const run = fixtureRuns.find((candidate) => candidate.runId === runId);
    if (!run) return { ok: false as const, error: "unknown_run" as const };
    const facts = normalizeFacts(input);
    if (!facts) return { ok: false as const, error: "invalid" as const };
    const events = await hashFacts(facts);
    return await this.env.FACTS.getByName(`facts/${run.project}/${run.environment}/${run.runId}`).append(run, events, this.env.CFLAG_TEST_FAULTS && interruptBeforeCommit);
  }

  async reserveFixtureOperation(operationId: string, inputDigest: string, record: string): Promise<Reservation> {
    return await this.env.CATALOG.getByName(catalogName).reserveOperation(operationId, inputDigest, record);
  }
  async getFixtureOperation(operationId: string): Promise<StoredOperation | null> {
    return await this.env.CATALOG.getByName(catalogName).getOperation(operationId);
  }
  async completeFixtureOperation(operationId: string) {
    return this.env.CATALOG.getByName(catalogName).completeOperation(operationId);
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

export default { fetch: handleAdmin } satisfies ExportedHandler<Env>;
