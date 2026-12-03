import { DurableObject } from "cloudflare:workers";

export type RecoveryAdmissionState = "open" | "draining" | "held";
export type RecoveryAdmissionStatus = { state: RecoveryAdmissionState; generation: number; active: number };
export type RecoveryOutstandingOperation = { id: string; kind: "capture" | "control" | "report" };

/**
 * A durable admission barrier. This is not an authorization or reconciliation
 * system: a caller may open it only after independently verifying the recovery
 * decision. Its application binding is local and test-only; it is not a
 * complete production hold.
 *
 * Leases never expire automatically. An interrupted operation therefore keeps
 * the barrier draining until an operator resolves its outcome; allowing a
 * timeout to imply completion could admit a restore while a write is in flight.
 */
export class RecoveryAdmission extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_admission (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, generation INTEGER NOT NULL)");
    ctx.storage.sql.exec("INSERT OR IGNORE INTO recovery_admission(id, state, generation) VALUES (1, 'held', 0)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS recovery_operations (id TEXT PRIMARY KEY, kind TEXT NOT NULL)");
  }

  private statusSync(): RecoveryAdmissionStatus {
    const row = this.ctx.storage.sql.exec<{ state: RecoveryAdmissionState; generation: number }>("SELECT state, generation FROM recovery_admission WHERE id = 1").one();
    const active = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM recovery_operations").one().n;
    return { state: row.state, generation: row.generation, active };
  }

  async status(): Promise<RecoveryAdmissionStatus> {
    return this.ctx.storage.transactionSync(() => this.statusSync());
  }

  /** Enumerate opaque operation IDs for reconciliation; this does not clear them. */
  async outstanding(after = "", limit = 50): Promise<{ operations: RecoveryOutstandingOperation[]; next: string | null }> {
    if (after !== "" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(after)) throw new Error("Invalid recovery operation cursor");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid recovery operation page size");
    return this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec<RecoveryOutstandingOperation>(
        "SELECT id, kind FROM recovery_operations WHERE id > ? ORDER BY id LIMIT ?", after, limit + 1,
      ).toArray();
      const operations = rows.slice(0, limit);
      return { operations, next: rows.length > limit ? operations[operations.length - 1].id : null };
    });
  }

  async begin(kind: "capture" | "control" | "report"): Promise<{ id: string; generation: number } | null> {
    if (!["capture", "control", "report"].includes(kind)) throw new Error("Invalid recovery operation kind");
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.statusSync();
      if (current.state !== "open") return null;
      const id = crypto.randomUUID();
      this.ctx.storage.sql.exec("INSERT INTO recovery_operations(id, kind) VALUES (?, ?)", id, kind);
      return { id, generation: current.generation };
    });
    await this.ctx.storage.sync();
    return result;
  }

  async finish(id: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => {
      const deleted = this.ctx.storage.sql.exec("DELETE FROM recovery_operations WHERE id = ?", id).rowsWritten;
      if (!deleted) return false;
      const current = this.statusSync();
      if (current.state === "draining" && current.active === 0) {
        this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = 'held' WHERE id = 1");
      }
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }

  async hold(): Promise<RecoveryAdmissionStatus> {
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.statusSync();
      if (current.state === "open") {
        this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = ?, generation = generation + 1 WHERE id = 1", current.active ? "draining" : "held");
      }
      return this.statusSync();
    });
    await this.ctx.storage.sync();
    return result;
  }

  async open(generation: number): Promise<boolean> {
    if (!Number.isSafeInteger(generation) || generation < 0) return false;
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.statusSync();
      if (current.state !== "held" || current.active !== 0 || current.generation !== generation) return false;
      this.ctx.storage.sql.exec("UPDATE recovery_admission SET state = 'open' WHERE id = 1");
      return true;
    });
    await this.ctx.storage.sync();
    return result;
  }
}
