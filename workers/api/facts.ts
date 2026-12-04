import { DurableObject } from "cloudflare:workers";
import { productionReleaseHeld } from "../../packages/release-hold";
import runs from "../fixture/runs.json";
import { scopeName } from "../names";
import { captureEventReference, withAdmission } from "../../packages/recovery-admission";
import { emitDiagnostic } from "../../packages/diagnostics";
import type { RecoveryAdmission } from "../recovery/admission";

interface RecoveryTestEnv {
  CFLAG_TEST_FAULTS: boolean;
  CFLAG_RECOVERY_TEST_GATE?: boolean;
  CFLAG_PROJECT: string;
  CFLAG_ENVIRONMENT: string;
  RECOVERY_GATE?: DurableObjectNamespace<RecoveryAdmission>;
}

export type Fact = {
  schemaVersion: 1;
  eventId: string;
  occurredAtMs: number;
  subjectKey: string;
  policyRevision: number;
} & ({ kind: "exposure"; arm: "control" | "treatment" } | { kind: "outcome"; conversionEvent: string });

export type CommitReceipt = { producerId: string; eventId: string; sequence: number };
export type CaptureResult = { ok: true; inserted: number; duplicates: number; receipts: CommitReceipt[]; accounting?: { rowsRead: number; rowsWritten: number } } | { ok: false; error: "invalid" | "unknown_run" | "conflict"; reason?: "outside_outcome_window" | "delivery_closed" | "enrollment_held" };
export type LifecycleAction = "pause" | "resume" | "stop" | "rollback";
export type LifecycleGateState = "active" | "paused" | "stopped" | "rolled_back";
export interface LifecycleGateReceipt {
  action: LifecycleAction;
  state: LifecycleGateState;
  revision: number;
  boundaryMs: number;
}
export const fixtureRuns = Object.values(runs).map((run) => ({
  ...run, project: "cflag", environment: "local", conversionEvent: "converted",
  attributionMs: 86400000, deliveryGraceMs: 3600000,
}));
export interface RunContract {
  runId: string;
  project: string;
  environment: string;
  policyRevision: number;
  startsAtMs: number;
  endsAtMs: number;
  conversionEvent: string;
  attributionMs: number;
  deliveryGraceMs: number;
}
type Run = RunContract;
type HashedFact = { fact: Fact; digest: string };

export function normalizeFacts(input: unknown): Fact[] | null {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50 || new TextEncoder().encode(JSON.stringify(input)).byteLength > 65536) return null;
  const normalized: Fact[] = [];
  for (const value of input) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const event = value as Record<string, unknown>;
    if (event.schemaVersion !== 1 || typeof event.eventId !== "string" || !event.eventId || typeof event.subjectKey !== "string" || !event.subjectKey || !Number.isSafeInteger(event.occurredAtMs) || !Number.isSafeInteger(event.policyRevision)) return null;
    const common = { schemaVersion: 1 as const, eventId: event.eventId, occurredAtMs: event.occurredAtMs as number, subjectKey: event.subjectKey, policyRevision: event.policyRevision as number };
    if (event.kind === "exposure" && (event.arm === "control" || event.arm === "treatment") && Object.keys(event).length === 7) normalized.push({ ...common, kind: "exposure", arm: event.arm });
    else if (event.kind === "outcome" && typeof event.conversionEvent === "string" && event.conversionEvent && Object.keys(event).length === 7) normalized.push({ ...common, kind: "outcome", conversionEvent: event.conversionEvent });
    else return null;
  }
  return normalized;
}

export async function hashFacts(facts: Fact[]): Promise<HashedFact[]> {
  return Promise.all(facts.map(async (fact) => {
    const bytes = new TextEncoder().encode(JSON.stringify(fact));
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return { fact, digest };
  }));
}

export interface BinaryAggregateV1 {
  schemaVersion: 1;
  control: { assigned: number; mature: number; converted: number };
  treatment: { assigned: number; mature: number; converted: number };
  crossoverSubjects: number;
}

export class ExperimentFacts extends DurableObject {
  private lastStorageSampleAtMs: number | null = null;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    if (productionReleaseHeld(env as RecoveryTestEnv) || (env as RecoveryTestEnv).CFLAG_RECOVERY_TEST_GATE) return;
    this.#initializeStorage();
  }
  #assertReleaseOpen(): void {
    if (productionReleaseHeld(this.env as RecoveryTestEnv)) throw new Error("Production release hold");
  }
  #initializeStorage(): void {
    const ctx = this.ctx;
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS topology_smoke (id INTEGER PRIMARY KEY, marker TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS run_contract (id INTEGER PRIMARY KEY CHECK(id = 1), contract TEXT NOT NULL)");
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS facts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, producer_id TEXT NOT NULL, event_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL, kind TEXT NOT NULL, subject_key TEXT NOT NULL,
      occurred_at_ms INTEGER NOT NULL, received_at_ms INTEGER NOT NULL, policy_revision INTEGER NOT NULL,
      arm TEXT, conversion_event TEXT, digest TEXT NOT NULL, UNIQUE(producer_id, event_id))`);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS final_receipt_gate (id INTEGER PRIMARY KEY CHECK(id = 1), watermark INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS lifecycle_gate (id INTEGER PRIMARY KEY CHECK(id = 1), state TEXT NOT NULL, revision INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS lifecycle_gate_events (operation_id TEXT PRIMARY KEY, action TEXT NOT NULL, revision INTEGER NOT NULL, receipt TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS enrollment_holds (start_ms INTEGER NOT NULL, start_sequence INTEGER NOT NULL, end_ms INTEGER)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS retired_run (id INTEGER PRIMARY KEY CHECK(id = 1), run_id TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS facts_attribution ON facts(kind, subject_key, occurred_at_ms, seq)");
  }

  /** Best-effort observation during existing traffic; never wakes an idle object. */
  private sampleStorage(run: Run): void {
    this.#assertReleaseOpen();
    const now = Date.now();
    if (this.lastStorageSampleAtMs !== null && now >= this.lastStorageSampleAtMs && now - this.lastStorageSampleAtMs < 60_000) return;
    try {
      const databaseBytes = this.ctx.storage.sql.databaseSize;
      if (!Number.isSafeInteger(databaseBytes) || databaseBytes < 0) return;
      emitDiagnostic({ event: "fact_storage_sample", scope: { project: run.project, environment: run.environment, runId: run.runId, policyRevision: run.policyRevision }, databaseBytes, observedAtMs: now });
      this.lastStorageSampleAtMs = now;
    } catch { /* Observation must never change a committed capture result. */ }
  }
  async testInitializeRecoveryFacts(): Promise<boolean> {
    this.#assertReleaseOpen();
    const env = this.env as RecoveryTestEnv;
    if (!env.CFLAG_TEST_FAULTS || !env.CFLAG_RECOVERY_TEST_GATE || env.CFLAG_ENVIRONMENT !== "local" || !env.RECOVERY_GATE) throw new Error("Recovery test unavailable");
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    const result = await withAdmission(gate, "control", async () => {
      this.#initializeStorage();
      await this.ctx.storage.sync();
      return true;
    }, known => known);
    return result.admitted;
  }
  async writeMarker(marker: string): Promise<void> {
    this.#assertReleaseOpen();
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO topology_smoke (id, marker) VALUES (1, ?)", marker);
  }
  async readMarker(): Promise<string | null> {
    this.#assertReleaseOpen();
    return this.ctx.storage.sql.exec<{ marker: string }>("SELECT marker FROM topology_smoke WHERE id = 1").toArray()[0]?.marker ?? null;
  }
  async aggregate(asOfMs: number, maxSequence: number): Promise<BinaryAggregateV1> {
    this.#assertReleaseOpen();
    if (this.ctx.storage.sql.exec("SELECT id FROM retired_run WHERE id = 1").toArray().length) throw new Error("Run retired");
    if (!Number.isSafeInteger(asOfMs) || asOfMs < 0 || !Number.isSafeInteger(maxSequence) || maxSequence < 0) throw new Error("Invalid aggregate inputs");
    const stored = this.ctx.storage.sql.exec<{ contract: string }>("SELECT contract FROM run_contract WHERE id = 1").toArray()[0];
    const contract = stored ? JSON.parse(stored.contract) as Run : null;
    const attributionMs = contract?.attributionMs ?? 86400000;
    const conversionEvent = contract?.conversionEvent ?? "converted";
    const cursor = this.ctx.storage.sql.exec<{
      control_assigned: number; control_mature: number; control_converted: number;
      treatment_assigned: number; treatment_mature: number; treatment_converted: number; crossovers: number;
    }>(`WITH visible AS (
      SELECT * FROM facts WHERE seq <= ?1 AND occurred_at_ms <= ?2
    ), ranked AS (
      SELECT subject_key, arm, occurred_at_ms,
        ROW_NUMBER() OVER (PARTITION BY subject_key ORDER BY occurred_at_ms, seq) AS position
      FROM visible WHERE kind = 'exposure'
    ), subjects AS (
      SELECT r.subject_key, r.arm, r.occurred_at_ms,
        CASE WHEN r.occurred_at_ms + ?3 <= ?2 THEN 1 ELSE 0 END AS mature,
        CASE WHEN EXISTS (SELECT 1 FROM visible o WHERE o.kind = 'outcome'
          AND o.subject_key = r.subject_key AND o.conversion_event = ?4
          AND o.occurred_at_ms >= r.occurred_at_ms AND o.occurred_at_ms < r.occurred_at_ms + ?3) THEN 1 ELSE 0 END AS converted,
        CASE WHEN EXISTS (SELECT 1 FROM ranked other WHERE other.subject_key = r.subject_key AND other.arm <> r.arm) THEN 1 ELSE 0 END AS crossover
      FROM ranked r WHERE r.position = 1
    ) SELECT
      COALESCE(SUM(arm = 'control'), 0) AS control_assigned,
      COALESCE(SUM((arm = 'control') * mature), 0) AS control_mature,
      COALESCE(SUM((arm = 'control') * mature * converted), 0) AS control_converted,
      COALESCE(SUM(arm = 'treatment'), 0) AS treatment_assigned,
      COALESCE(SUM((arm = 'treatment') * mature), 0) AS treatment_mature,
      COALESCE(SUM((arm = 'treatment') * mature * converted), 0) AS treatment_converted,
      COALESCE(SUM(crossover), 0) AS crossovers FROM subjects`, maxSequence, asOfMs, attributionMs, conversionEvent);
    const row = cursor.one();
    console.log(JSON.stringify({ event: "aggregate_completed", runId: contract?.runId, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten }));
    return { schemaVersion: 1,
      control: { assigned: row.control_assigned, mature: row.control_mature, converted: row.control_converted },
      treatment: { assigned: row.treatment_assigned, mature: row.treatment_mature, converted: row.treatment_converted },
      crossoverSubjects: row.crossovers };
  }
  async benchmarkStats() {
    this.#assertReleaseOpen();
    const cursor = this.ctx.storage.sql.exec<{ total: number; exposures: number; outcomes: number; watermark: number }>(
      "SELECT COUNT(*) AS total, COALESCE(SUM(kind = 'exposure'), 0) AS exposures, COALESCE(SUM(kind = 'outcome'), 0) AS outcomes, COALESCE(MAX(seq), 0) AS watermark FROM facts"
    );
    const counts = cursor.one();
    return { ...counts, databaseBytes: this.ctx.storage.sql.databaseSize, rowsRead: cursor.rowsRead };
  }

  async watermark(final: boolean): Promise<number> {
    this.#assertReleaseOpen();
    return this.#admittedWatermark(final);
  }
  async testRecoveryWatermark(final: boolean, fault: "delay-after-admission" | "fail-after-sync"): Promise<number> {
    this.#assertReleaseOpen();
    const env = this.env as RecoveryTestEnv;
    if (env.CFLAG_TEST_FAULTS !== true || env.CFLAG_RECOVERY_TEST_GATE !== true || env.CFLAG_ENVIRONMENT !== "local" || !["delay-after-admission", "fail-after-sync"].includes(fault)) throw new Error("Recovery test unavailable");
    return this.#admittedWatermark(final, fault);
  }
  async #admittedWatermark(final: boolean, fault?: "delay-after-admission" | "fail-after-sync"): Promise<number> {
    const env = this.env as RecoveryTestEnv;
    if (!env.CFLAG_RECOVERY_TEST_GATE) return this.#watermark(final);
    if (!env.RECOVERY_GATE) throw new Error("Recovery admission unavailable");
    if (typeof final !== "boolean") throw new Error("Invalid watermark request");
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    // The direct DO call needs its own lease: its caller may stop waiting while
    // this object is still committing the final receipt gate.
    const result = await withAdmission(gate, "report", async () => {
      if (fault === "delay-after-admission") await new Promise(resolve => setTimeout(resolve, 2500));
      const watermark = this.#watermark(final);
      await this.ctx.storage.sync();
      if (fault === "fail-after-sync") throw new Error("Injected uncertain watermark result");
      return watermark;
    }, () => true, { type: "facts-watermark", objectId: this.ctx.id.toString(), final });
    if (!result.admitted) throw new Error("Recovery hold");
    return result.value;
  }
  #watermark(final: boolean): number {
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ contract: string }>("SELECT contract FROM run_contract WHERE id = 1").toArray()[0];
      if (!row) throw new Error("Missing contract");
      const run = JSON.parse(row.contract) as Run;
      if (final && Date.now() < run.endsAtMs + run.attributionMs + run.deliveryGraceMs) throw new Error("Receipt gate open");
      if (final) {
        const closed = this.ctx.storage.sql.exec<{ watermark: number }>("SELECT watermark FROM final_receipt_gate WHERE id = 1").toArray()[0];
        if (closed) return closed.watermark;
      }
      const watermark = this.ctx.storage.sql.exec<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM facts").one().seq;
      if (final) this.ctx.storage.sql.exec("INSERT INTO final_receipt_gate(id, watermark) VALUES (1, ?)", watermark);
      return watermark;
    });
  }
  async initialize(run: Run): Promise<boolean> {
    this.#assertReleaseOpen();
    const contract = JSON.stringify(run);
    const result = this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.sql.exec("SELECT id FROM retired_run WHERE id = 1").toArray().length) return false;
      const existing = this.ctx.storage.sql.exec<{ contract: string }>("SELECT contract FROM run_contract WHERE id = 1").toArray()[0];
      if (existing) return existing.contract === contract;
      this.ctx.storage.sql.exec("INSERT INTO run_contract(id, contract) VALUES (1, ?)", contract);
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }

  /** Seal before deleting so an in-flight append cannot recreate retired facts. */
  async retire(run: Run): Promise<boolean> {
    this.#assertReleaseOpen();
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const retired = sql.exec<{ run_id: string }>("SELECT run_id FROM retired_run WHERE id = 1").toArray()[0];
      if (retired) return retired.run_id === run.runId;
      const existing = sql.exec<{ contract: string }>("SELECT contract FROM run_contract WHERE id = 1").toArray()[0];
      if (!existing || existing.contract !== JSON.stringify(run)) return false;
      sql.exec("INSERT INTO retired_run(id, run_id) VALUES (1, ?)", run.runId);
      for (const table of ["facts", "run_contract", "final_receipt_gate", "lifecycle_gate", "lifecycle_gate_events", "enrollment_holds"]) sql.exec(`DELETE FROM ${table}`);
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }

  async testRetirementEvidence(runId: string): Promise<boolean> {
    this.#assertReleaseOpen();
    const env = this.env as RecoveryTestEnv;
    if (!env.CFLAG_TEST_FAULTS || !env.CFLAG_RECOVERY_TEST_GATE || env.CFLAG_ENVIRONMENT !== "local") throw new Error("Recovery test unavailable");
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const marker = sql.exec<{ run_id: string }>("SELECT run_id FROM retired_run WHERE id = 1").toArray()[0];
      if (!marker || marker.run_id !== runId) return false;
      return ["facts", "run_contract", "final_receipt_gate", "lifecycle_gate", "lifecycle_gate_events", "enrollment_holds"].every(table => sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length === 0);
    });
  }

  async applyLifecycle(run: Run, action: LifecycleAction, revision: number, operationId: string): Promise<LifecycleGateReceipt | null> {
    this.#assertReleaseOpen();
    return this.#admittedLifecycle(run, action, revision, operationId);
  }
  async testRecoveryLifecycle(run: Run, action: LifecycleAction, revision: number, operationId: string, fault: "delay-after-admission" | "fail-after-sync"): Promise<LifecycleGateReceipt | null> {
    this.#assertReleaseOpen();
    const env = this.env as RecoveryTestEnv;
    if (env.CFLAG_TEST_FAULTS !== true || env.CFLAG_RECOVERY_TEST_GATE !== true || env.CFLAG_ENVIRONMENT !== "local" || !["delay-after-admission", "fail-after-sync"].includes(fault)) throw new Error("Recovery test unavailable");
    return this.#admittedLifecycle(run, action, revision, operationId, fault);
  }
  async #admittedLifecycle(run: Run, action: LifecycleAction, revision: number, operationId: string, fault?: "delay-after-admission" | "fail-after-sync"): Promise<LifecycleGateReceipt | null> {
    if (!["pause", "resume", "stop", "rollback"].includes(action) || !Number.isSafeInteger(revision) || !operationId) return null;
    const env = this.env as RecoveryTestEnv;
    if (!env.CFLAG_RECOVERY_TEST_GATE) return this.#applyLifecycle(run, action, revision, operationId);
    if (!env.RECOVERY_GATE) throw new Error("Recovery admission unavailable");
    if (revision < 0 || !/^[A-Za-z0-9_.:-]{1,128}$/.test(operationId)) throw new Error("Invalid lifecycle recovery context");
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    const result = await withAdmission(gate, "control", async () => {
      if (fault === "delay-after-admission") await new Promise(resolve => setTimeout(resolve, 2500));
      const receipt = await this.#applyLifecycle(run, action, revision, operationId);
      if (fault === "fail-after-sync") throw new Error("Injected uncertain lifecycle result");
      return receipt;
    }, () => true, { type: "facts-lifecycle", objectId: this.ctx.id.toString(), action, revision, operationId });
    if (!result.admitted) throw new Error("Recovery hold");
    return result.value;
  }
  async #applyLifecycle(run: Run, action: LifecycleAction, revision: number, operationId: string): Promise<LifecycleGateReceipt | null> {
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const stored = sql.exec<{ contract: string }>("SELECT contract FROM run_contract WHERE id = 1").toArray()[0];
      if (!stored || stored.contract !== JSON.stringify(run)) return null;
      const previous = sql.exec<{ action: string; revision: number; receipt: string }>(
        "SELECT action, revision, receipt FROM lifecycle_gate_events WHERE operation_id = ?", operationId
      ).toArray()[0];
      if (previous) return previous.action === action && previous.revision === revision ? JSON.parse(previous.receipt) as LifecycleGateReceipt : null;
      const current = sql.exec<{ state: LifecycleGateState; revision: number }>("SELECT state, revision FROM lifecycle_gate WHERE id = 1").toArray()[0] ?? { state: "active", revision: 1 };
      if (revision !== current.revision + 1 || current.state === "stopped" || current.state === "rolled_back") return null;
      if (action === "pause" && (current.state !== "active" || Date.now() >= run.endsAtMs)) return null;
      if (action === "resume" && (current.state !== "paused" || Date.now() >= run.endsAtMs)) return null;

      const boundaryMs = Date.now();
      if (action === "pause" || ((action === "stop" || action === "rollback") && current.state === "active")) {
        const sequence = sql.exec<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM facts").one().seq;
        sql.exec("INSERT INTO enrollment_holds(start_ms, start_sequence, end_ms) VALUES (?, ?, NULL)", boundaryMs, sequence);
      } else if (action === "resume") {
        sql.exec("UPDATE enrollment_holds SET end_ms = ? WHERE end_ms IS NULL", boundaryMs);
      }
      const state: LifecycleGateState = action === "pause" ? "paused" : action === "resume" ? "active" : action === "stop" ? "stopped" : "rolled_back";
      const receipt: LifecycleGateReceipt = { action, state, revision, boundaryMs };
      sql.exec("INSERT INTO lifecycle_gate(id, state, revision) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, revision = excluded.revision", state, revision);
      sql.exec("INSERT INTO lifecycle_gate_events(operation_id, action, revision, receipt) VALUES (?, ?, ?, ?)", operationId, action, revision, JSON.stringify(receipt));
      return receipt;
    });
    await this.ctx.storage.sync();
    return result;
  }
  async inspectLifecycle(run: Run, operationId: string) {
    this.#assertReleaseOpen();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const contract = sql.exec<{ contract: string }>("SELECT contract FROM run_contract WHERE id = 1").toArray()[0];
      if (!contract || contract.contract !== JSON.stringify(run)) return null;
      const event = sql.exec<{ receipt: string }>("SELECT receipt FROM lifecycle_gate_events WHERE operation_id = ?", operationId).toArray()[0];
      const gate = sql.exec<{ state: LifecycleGateState; revision: number }>("SELECT state, revision FROM lifecycle_gate WHERE id = 1").toArray()[0] ?? { state: "active", revision: 1 };
      return { gate, receipt: event ? JSON.parse(event.receipt) as LifecycleGateReceipt : null };
    });
  }
  async append(run: Run, events: HashedFact[], interruptBeforeCommit = false, producerId = "cflag-fixture", initializeFixture = false, testReceiptTime?: number): Promise<CaptureResult> {
    this.#assertReleaseOpen();
    return this.#admittedAppend(run, events, interruptBeforeCommit, producerId, initializeFixture, testReceiptTime);
  }
  async testRecoveryAppend(run: Run, events: HashedFact[], producerId: string, fault: "delay-after-admission" | "fail-after-sync"): Promise<CaptureResult> {
    this.#assertReleaseOpen();
    const env = this.env as RecoveryTestEnv;
    if (env.CFLAG_TEST_FAULTS !== true || env.CFLAG_RECOVERY_TEST_GATE !== true || env.CFLAG_ENVIRONMENT !== "local" || !["delay-after-admission", "fail-after-sync"].includes(fault)) throw new Error("Recovery test unavailable");
    return this.#admittedAppend(run, events, false, producerId, false, undefined, fault);
  }
  async #admittedAppend(run: Run, events: HashedFact[], interruptBeforeCommit: boolean, producerId: string, initializeFixture: boolean, testReceiptTime?: number, fault?: "delay-after-admission" | "fail-after-sync"): Promise<CaptureResult> {
    const env = this.env as RecoveryTestEnv;
    if (!env.CFLAG_RECOVERY_TEST_GATE) return this.#appendFacts(run, events, interruptBeforeCommit, producerId, initializeFixture, testReceiptTime);
    if (!env.RECOVERY_GATE) throw new Error("Recovery admission unavailable");
    if (!run || typeof run.runId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(run.runId) || typeof producerId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(producerId) || !Array.isArray(events) || events.length < 1 || events.length > 50) throw new Error("Invalid recovery capture context");
    // Snapshot before awaiting hashing/admission so the context and the
    // operation use exactly the same events if a caller mutates its arguments.
    const copiedRun = structuredClone(run), copiedEvents = structuredClone(events);
    if (copiedEvents.some(event => !event || !event.fact || typeof event.fact.eventId !== "string" || !event.fact.eventId || typeof event.digest !== "string" || !/^[0-9a-f]{64}$/.test(event.digest))) throw new Error("Invalid recovery capture context");
    const fingerprints = await Promise.all(copiedEvents.map(async ({ fact, digest }) => ({ eventRef: await captureEventReference(producerId, fact.eventId), factDigest: digest })));
    const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
    // A parent Capture lease does not prove a direct facts RPC has settled.
    const result = await withAdmission(gate, "capture", async () => {
      if (fault === "delay-after-admission") await new Promise(resolve => setTimeout(resolve, 2500));
      const capture = await this.#appendFacts(copiedRun, copiedEvents, interruptBeforeCommit, producerId, initializeFixture, testReceiptTime);
      if (fault === "fail-after-sync") throw new Error("Injected uncertain facts append result");
      return capture;
    }, () => true, { type: "facts-append", objectId: this.ctx.id.toString(), runId: copiedRun.runId, producerId, events: fingerprints });
    if (!result.admitted) throw new Error("Recovery hold");
    return result.value;
  }
  async #appendFacts(run: Run, events: HashedFact[], interruptBeforeCommit: boolean, producerId: string, initializeFixture: boolean, testReceiptTime?: number): Promise<CaptureResult> {
    const contract = JSON.stringify(run);
    try {
      const counts = this.ctx.storage.transactionSync(() => {
        if (this.ctx.storage.sql.exec("SELECT id FROM retired_run WHERE id = 1").toArray().length) throw new Error("unknown_run");
        const receiptTime = testReceiptTime ?? Date.now();
        const stored = this.ctx.storage.sql.exec<{ contract: string }>("SELECT contract FROM run_contract WHERE id = 1").toArray()[0];
        if (stored && stored.contract !== contract) throw new Error("invalid");
        if (!stored && !initializeFixture) throw new Error("invalid");
        if (!stored) this.ctx.storage.sql.exec("INSERT INTO run_contract(id, contract) VALUES (1, ?)", contract);
        const closed = this.ctx.storage.sql.exec("SELECT id FROM final_receipt_gate WHERE id = 1").toArray().length > 0;
        let inserted = 0;
        let duplicates = 0;
        let rowsRead = 0;
        let rowsWritten = 0;
        const receipts: CommitReceipt[] = [];
        for (const { fact, digest } of events) {
          const lookup = this.ctx.storage.sql.exec<{ digest: string; seq: number }>("SELECT digest, seq FROM facts WHERE producer_id = ? AND event_id = ?", producerId, fact.eventId);
          const previous = lookup.toArray()[0];
          rowsRead += lookup.rowsRead;
          if (previous) {
            if (previous.digest !== digest) throw new Error("conflict");
            duplicates++;
            receipts.push({ producerId, eventId: fact.eventId, sequence: previous.seq });
            continue;
          }
          const end = fact.kind === "exposure" ? run.endsAtMs : run.endsAtMs + run.attributionMs;
          if (fact.kind === "outcome" && fact.occurredAtMs >= end) throw new Error("outside_outcome_window");
          if (closed || receiptTime >= run.endsAtMs + run.attributionMs + run.deliveryGraceMs) throw new Error("delivery_closed");
          if (fact.policyRevision !== run.policyRevision || fact.occurredAtMs < run.startsAtMs || fact.occurredAtMs >= end || (fact.kind === "outcome" && fact.conversionEvent !== run.conversionEvent)) throw new Error("invalid");
          if (fact.kind === "exposure") {
            const holdLookup = this.ctx.storage.sql.exec<{ start_ms: number; start_sequence: number }>(
              "SELECT start_ms, start_sequence FROM enrollment_holds WHERE start_ms <= ? AND (end_ms IS NULL OR ? < end_ms) ORDER BY start_ms DESC LIMIT 1",
              fact.occurredAtMs, fact.occurredAtMs
            );
            const hold = holdLookup.toArray()[0];
            rowsRead += holdLookup.rowsRead;
            if (hold) {
              const assignmentLookup = this.ctx.storage.sql.exec<{ arm: string; policy_revision: number }>(
                "SELECT arm, policy_revision FROM facts WHERE kind = 'exposure' AND subject_key = ? AND (occurred_at_ms < ? OR seq <= ?) ORDER BY occurred_at_ms, seq LIMIT 1",
                fact.subjectKey, hold.start_ms, hold.start_sequence
              );
              const assignment = assignmentLookup.toArray()[0];
              rowsRead += assignmentLookup.rowsRead;
              if (!assignment || assignment.arm !== fact.arm || assignment.policy_revision !== fact.policyRevision) throw new Error("enrollment_held");
            }
          }
          const write = this.ctx.storage.sql.exec("INSERT INTO facts(producer_id,event_id,schema_version,kind,subject_key,occurred_at_ms,received_at_ms,policy_revision,arm,conversion_event,digest) VALUES(?,?,?,?,?,?,?,?,?,?,?)", producerId, fact.eventId, fact.schemaVersion, fact.kind, fact.subjectKey, fact.occurredAtMs, receiptTime, fact.policyRevision, fact.kind === "exposure" ? fact.arm : null, fact.kind === "outcome" ? fact.conversionEvent : null, digest);
          rowsWritten += write.rowsWritten;
          inserted++;
          const sequence = this.ctx.storage.sql.exec<{ seq: number }>("SELECT last_insert_rowid() AS seq").one().seq;
          receipts.push({ producerId, eventId: fact.eventId, sequence });
          if (interruptBeforeCommit) throw new Error("injected interruption");
        }
        return { inserted, duplicates, receipts, ...(producerId === "cflag-benchmark" ? { accounting: { rowsRead, rowsWritten } } : {}) };
      });
      await this.ctx.storage.sync();
      this.sampleStorage(run);
      return { ok: true, ...counts };
    } catch (error) {
      if (error instanceof Error && error.message === "unknown_run") return { ok: false, error: "unknown_run" };
      if (error instanceof Error && (error.message === "outside_outcome_window" || error.message === "delivery_closed" || error.message === "enrollment_held")) {
        return { ok: false, error: "invalid", reason: error.message };
      }
      if (error instanceof Error && (error.message === "conflict" || error.message === "invalid")) return { ok: false, error: error.message };
      throw error;
    }
  }
}
