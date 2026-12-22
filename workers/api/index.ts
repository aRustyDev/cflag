import { observeCapture, observeCatalog } from "./telemetry";
import { Jobs } from "./jobs";
import type { BinaryAggregateV1 } from "./facts";
import { handleAdmin, type AdminEnv, type DraftRun } from "./admin";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { catalogName, factsName, scopedCatalogName, scopedFactsName } from "../names";
import type { ReportRunner, AggregateResult } from "../report";
import { ExperimentFacts, fixtureRuns, hashFacts, normalizeFacts } from "./facts";
import type { CaptureResult, RunContract } from "./facts";
export { ExperimentFacts } from "./facts";

type Reservation = { ok: true; record: string; completed: boolean } | { ok: false };
type StoredOperation = { record: string; completed: number };

export function factContract(run: DraftRun): RunContract {
  return { runId: run.runId, project: run.project, environment: run.environment,
    policyRevision: run.revision, startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs,
    conversionEvent: run.conversionEvent, attributionMs: run.attributionMs, deliveryGraceMs: run.deliveryGraceMs };
}

interface Env extends AdminEnv {
  CFLAG_TEST_FAULTS: boolean;
  CATALOG: DurableObjectNamespace<ExperimentCatalog>;
  FACTS: DurableObjectNamespace<ExperimentFacts>;
  REPORT_RUNNER: Service<ReportRunner>;
  CFLAG_POC_FIXTURES: boolean;
  CFLAG_PRODUCERS: string[];
  CFLAG_BENCHMARK_RUN_ID: string;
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
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS publish_intents (run_id TEXT PRIMARY KEY, definition TEXT NOT NULL, digest TEXT NOT NULL, app_id TEXT NOT NULL, lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0, failure TEXT)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, actor TEXT NOT NULL, request_key TEXT NOT NULL, revision INTEGER NOT NULL, action TEXT NOT NULL, at_ms INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS publish_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, actor TEXT NOT NULL, request_key TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, at_ms INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_jobs (id TEXT PRIMARY KEY, dedupe_key TEXT UNIQUE, record TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_snapshots (id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, record TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_latest (run_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_migrations (name TEXT PRIMARY KEY)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS report_migration_progress (name TEXT PRIMARY KEY, last_id TEXT NOT NULL)");
    if (new Jobs(ctx.storage).prepareMigration()) {
      ctx.blockConcurrencyWhile(async () => {
        if (await ctx.storage.getAlarm() === null) await ctx.storage.setAlarm(Date.now());
      });
    }
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS fixture_operations (operation_id TEXT PRIMARY KEY, input_digest TEXT NOT NULL, record TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0)");
  }
  async submitReport(runId: string, actor: string, key: string) { const result = new Jobs(this.ctx.storage).submit(runId, actor, key); await this.ctx.storage.sync(); return result; }
  async reportJob(id: string) { return new Jobs(this.ctx.storage).get(id); }
  async latestReport(runId: string) {
    const jobs = new Jobs(this.ctx.storage);
    return jobs.migrationPending()
      ? { migrating: true as const }
      : { migrating: false as const, snapshot: jobs.latest(runId) };
  }
  async alarm() {
    if (new Jobs(this.ctx.storage).migrateLegacyBatch()) await this.ctx.storage.setAlarm(Date.now() + 100);
  }
  async enqueueReports(time: number) { new Jobs(this.ctx.storage).enqueueCron(time); await this.ctx.storage.sync(); }
  async eligibleReports(limit: number) { return new Jobs(this.ctx.storage).eligible(limit); }
  async claimReport(id: string, correlation?: string) { return observeCatalog("claim", async () => { const job = new Jobs(this.ctx.storage).claim(id); await this.ctx.storage.sync(); return job; }, correlation); }
  async updateReport(id: string, token: string, action: "watermark" | "complete" | "failure", value: number | BinaryAggregateV1 | null, correlation?: string) { return observeCatalog(action === "watermark" || action === "complete" || action === "failure" ? action : "invalid", async () => { const result = new Jobs(this.ctx.storage).update(id, token, action, value); await this.ctx.storage.sync(); return result; }, correlation); }
  async createDraft(actor: string, key: string, digest: string, run: DraftRun): Promise<{ status: number; run?: DraftRun }> {
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'create-draft' AND request_key = ?", actor, key).toArray()[0];
      if (prior) return prior.digest === digest ? { status: 201, run: JSON.parse(prior.response) as DraftRun } : { status: 409 };
      if (sql.exec("SELECT id FROM runs WHERE flag_key = ?", run.flagKey).toArray().length) return { status: 409 };
      const response = JSON.stringify(run);
      sql.exec("INSERT INTO runs (id, flag_key, record) VALUES (?, ?, ?)", run.runId, run.flagKey, response);
      sql.exec("INSERT INTO admin_audit(run_id, actor, request_key, revision, action, at_ms) VALUES (?, ?, ?, ?, ?, ?)", run.runId, actor, key, run.revision, "create-draft", Date.now());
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

  async claimPublish(runId: string, revision: number, actor: string, key: string, requestDigest: string, definition: string, digest: string, appId: string) {
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).toArray()[0];
      if (!row) return { status: 404 };
      const run = JSON.parse(row.record) as DraftRun;
      if (run.revision !== revision) return { status: 409 };
      const prior = sql.exec<{ digest: string; response: string }>("SELECT digest, response FROM api_idempotency WHERE actor = ? AND action = 'publish' AND request_key = ?", actor, key).toArray()[0];
      if (prior && prior.digest !== requestDigest) return { status: 409 };
      if (prior?.response) return { status: 200, run: JSON.parse(prior.response) as DraftRun };
      if (run.publicationState === "conflict") return { status: 409 };
      const intent = sql.exec<{ digest: string; definition: string; app_id: string; lease_until: number }>("SELECT digest, definition, app_id, lease_until FROM publish_intents WHERE run_id = ?", runId).toArray()[0];
      if (intent && (intent.digest !== digest || intent.definition !== definition || intent.app_id !== appId)) return { status: 409 };
      if (run.publicationState === "confirmed") {
        if (!prior) sql.exec("INSERT INTO api_idempotency(actor, action, request_key, digest, response) VALUES (?, 'publish', ?, ?, ?)", actor, key, requestDigest, row.record);
        return { status: 200, run };
      }
      if (intent && intent.lease_until > Date.now()) return { status: 503 };
      const token = crypto.randomUUID();
      const now = Date.now();
      if (!prior) sql.exec("INSERT INTO api_idempotency(actor, action, request_key, digest, response) VALUES (?, 'publish', ?, ?, '')", actor, key, requestDigest);
      if (!intent) sql.exec("INSERT INTO publish_intents(run_id, definition, digest, app_id, lease_token, lease_until) VALUES (?, ?, ?, ?, ?, ?)", runId, definition, digest, appId, token, now + 120000);
      else sql.exec("UPDATE publish_intents SET lease_token = ?, lease_until = ? WHERE run_id = ?", token, now + 120000, runId);
      run.publicationState = "publishing";
      run.desiredPolicy = { digest, appId };
      sql.exec("UPDATE runs SET record = ? WHERE id = ?", JSON.stringify(run), runId);
      sql.exec("INSERT INTO publish_audit(run_id,actor,request_key,revision,state,at_ms) VALUES (?,?,?,?,?,?)", runId, actor, key, revision, "publishing", now);
      return { status: 202, run, token };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async markLedgerInitialized(runId: string, token: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const intent = sql.exec<{ lease_token: string; lease_until: number }>("SELECT lease_token, lease_until FROM publish_intents WHERE run_id = ?", runId).toArray()[0];
      if (!intent || intent.lease_token !== token || intent.lease_until <= Date.now()) return false;
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).one();
      const run = JSON.parse(row.record) as DraftRun;
      run.ledgerInitialized = true;
      sql.exec("UPDATE runs SET record = ? WHERE id = ?", JSON.stringify(run), runId);
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }

  async finishPublish(runId: string, token: string, actor: string, key: string, state: "confirmed" | "conflict" | "retryable", testConfirmedAtMs?: number) {
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const intent = sql.exec<{ digest: string; app_id: string; lease_token: string; lease_until: number }>("SELECT digest, app_id, lease_token, lease_until FROM publish_intents WHERE run_id = ?", runId).toArray()[0];
      if (!intent || intent.lease_token !== token || intent.lease_until <= Date.now()) return { status: 503 };
      const row = sql.exec<{ record: string }>("SELECT record FROM runs WHERE id = ?", runId).one();
      const run = JSON.parse(row.record) as DraftRun;
      const now = Date.now();
      if (state === "confirmed") {
        run.publicationState = "confirmed";
        run.ledgerInitialized = true;
        run.confirmedPolicy = { digest: intent.digest, appId: intent.app_id };
        const confirmedAtMs = (this.env as Env).CFLAG_TEST_FAULTS && testConfirmedAtMs !== undefined ? testConfirmedAtMs : now;
        run.launchWarning = confirmedAtMs > run.startsAtMs - 60000;
      } else if (state === "conflict") run.publicationState = "conflict";
      sql.exec("UPDATE runs SET record = ? WHERE id = ?", JSON.stringify(run), runId);
      sql.exec("UPDATE publish_intents SET lease_token = NULL, lease_until = 0, failure = ? WHERE run_id = ?", state === "retryable" ? "transport" : null, runId);
      sql.exec("INSERT INTO publish_audit(run_id,actor,request_key,revision,state,at_ms) VALUES (?,?,?,?,?,?)", runId, actor, key, run.revision, state, now);
      if (state === "confirmed") sql.exec("UPDATE api_idempotency SET response = ? WHERE actor = ? AND action = 'publish' AND request_key = ?", JSON.stringify(run), actor, key);
      return state === "confirmed" ? { status: 200, run } : { status: state === "conflict" ? 409 : 503 };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async confirmFixture(runId: string): Promise<void> {
    const env = this.env as Env;
    if (!env.CFLAG_TEST_FAULTS) throw new Error("Test fixtures disabled");
    const run = await this.getDraft(runId);
    if (!run) throw new Error("Unknown run");
    run.publicationState = "confirmed";
    run.ledgerInitialized = true;
    this.ctx.storage.sql.exec("UPDATE runs SET record = ? WHERE id = ?", JSON.stringify(run), runId);
    await this.ctx.storage.sync();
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

export class Capture extends WorkerEntrypoint<Env, { producerId: string }> {
  async #confirmedDraft(runId: string): Promise<DraftRun | null> {
    const catalog = this.env.CATALOG.getByName(scopedCatalogName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT));
    const draft = await catalog.getDraft(runId);
    return draft?.publicationState === "confirmed" && draft.ledgerInitialized ? draft : null;
  }

  #allowsRun(producerId: string, runId: string): boolean {
    return this.env.CFLAG_PRODUCERS.includes(producerId) &&
      (producerId !== "cflag-benchmark" || (!!this.env.CFLAG_BENCHMARK_RUN_ID && runId === this.env.CFLAG_BENCHMARK_RUN_ID));
  }

  async conversionMetric(runId: string): Promise<string | null> {
    if (!this.ctx.props?.producerId || !this.#allowsRun(this.ctx.props.producerId, runId)) return null;
    return (await this.#confirmedDraft(runId))?.conversionEvent ?? null;
  }

  async testManagedAggregate(runId: string, asOfMs: number, maxSequence: number): Promise<AggregateResult> {
    if (!this.env.CFLAG_TEST_FAULTS) return { ok: false, error: "unknown_run" };
    if (!Number.isSafeInteger(asOfMs) || asOfMs < 0 || !Number.isSafeInteger(maxSequence) || maxSequence < 0) return { ok: false, error: "invalid" };
    const run = await this.#confirmedDraft(runId);
    if (!run) return { ok: false, error: "unknown_run" };
    const facts = this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId));
    return { ok: true, aggregate: await facts.aggregate(asOfMs, maxSequence) };
  }

  async append(runId: string, input: unknown, interruptBeforeCommit = false, testReceiptTime?: number): Promise<CaptureResult> {
    return observeCapture(async () => {
    const producerId = this.ctx.props?.producerId;
    if (!producerId || !this.#allowsRun(producerId, runId)) return { ok: false, error: "unknown_run" };
    const fixture = this.env.CFLAG_POC_FIXTURES ? fixtureRuns.find((candidate) => candidate.runId === runId && candidate.project === this.env.CFLAG_PROJECT && candidate.environment === this.env.CFLAG_ENVIRONMENT) : undefined;
    const draft = fixture ? null : await this.#confirmedDraft(runId);
    const run = fixture ?? (draft && factContract(draft));
    if (!run) return { ok: false, error: "unknown_run" };
    const facts = normalizeFacts(input);
    if (!facts) return { ok: false, error: "invalid" };
    const events = await hashFacts(facts);
    return await this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId)).append(run, events, this.env.CFLAG_TEST_FAULTS && interruptBeforeCommit, producerId, !!fixture, this.env.CFLAG_TEST_FAULTS ? testReceiptTime : undefined);
    });
  }

  async benchmarkStats(runId: string) {
    if (this.ctx.props?.producerId !== "cflag-benchmark" || !this.#allowsRun("cflag-benchmark", runId)) throw new Error("Unavailable");
    const run = await this.#confirmedDraft(runId);
    if (!run) throw new Error("Unknown run");
    return await this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId)).benchmarkStats();
  }

  async testReport(action: string, id: string, token = "", value = 0) {
    if (!this.env.CFLAG_TEST_FAULTS) throw new Error("Test fixtures disabled");
    const catalog = this.env.CATALOG.getByName(scopedCatalogName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT));
    if (action === "claim") return catalog.claimReport(id);
    if (action === "watermark") return catalog.updateReport(id, token, "watermark", value);
    if (action === "failure") return catalog.updateReport(id, token, "failure", null);
    if (action === "complete") return catalog.updateReport(id, token, "complete", { schemaVersion: 1, control: { assigned: 0, mature: 0, converted: 0 }, treatment: { assigned: 0, mature: 0, converted: 0 }, crossoverSubjects: 0 });
    throw new Error("Invalid action");
  }

  async setupFixture(runId: string): Promise<void> {
    if (!this.env.CFLAG_TEST_FAULTS) throw new Error("Test fixtures disabled");
    const catalog = this.env.CATALOG.getByName(scopedCatalogName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT));
    const draft = await catalog.getDraft(runId);
    if (!draft || draft.publicationState !== "draft") throw new Error("Unknown draft");
    const run = factContract(draft);
    const initialized = await this.env.FACTS.getByName(scopedFactsName(run.project, run.environment, run.runId)).initialize(run);
    if (!initialized) throw new Error("Contract conflict");
    await catalog.confirmFixture(runId);
  }

  async reserveFixtureOperation(operationId: string, inputDigest: string, record: string): Promise<Reservation> {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    return await this.env.CATALOG.getByName(catalogName).reserveOperation(operationId, inputDigest, record);
  }
  async getFixtureOperation(operationId: string): Promise<StoredOperation | null> {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    return await this.env.CATALOG.getByName(catalogName).getOperation(operationId);
  }
  async completeFixtureOperation(operationId: string) {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    return this.env.CATALOG.getByName(catalogName).completeOperation(operationId);
  }

  async aggregateSmoke(runId: string, asOfMs: number, maxSequence: number): Promise<AggregateResult> {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) return { ok: false, error: "unknown_run" };
    return await this.env.REPORT_RUNNER.aggregate(runId, asOfMs, maxSequence);
  }

  async writeSmoke(marker: string) {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    await this.env.CATALOG.getByName(catalogName).writeMarker(marker);
    await this.env.FACTS.getByName(factsName).writeMarker(marker);
  }

  async readSmoke() {
    if (!this.env.CFLAG_POC_FIXTURES && !this.env.CFLAG_TEST_FAULTS) throw new Error("Fixture disabled");
    const catalog = await this.env.CATALOG.getByName(catalogName).readMarker();
    const facts = await this.env.FACTS.getByName(factsName).readMarker();
    const report = await this.env.REPORT_RUNNER.readSmoke();
    return { catalogName, factsName, catalog, facts, report };
  }
}

export default { fetch: handleAdmin } satisfies ExportedHandler<Env>;
