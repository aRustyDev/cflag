import { scopedCatalogName, scopedFactsName, scopeName } from "../names";

type InventoryState = "active" | "retirement_pending" | "retired";
type Row = { run_id: string; state: InventoryState; record: string | null };
const maxRuns = 1000;
const safeId = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * Read candidate object names from an already-held catalog. This is not a
 * complete inventory: object existence, orphaned objects, other namespaces,
 * external state and the hold itself must be checked independently.
 */
export function readCatalogInventory(storage: DurableObjectStorage, project: string, environment: string) {
  const scope = scopeName(project, environment);
  return storage.transactionSync(() => {
    const rows = storage.sql.exec<Row>(`SELECT id AS run_id, 'active' AS state, record FROM runs
      UNION ALL SELECT run_id, 'retirement_pending' AS state, record FROM retention_intents
      UNION ALL SELECT run_id, 'retired' AS state, NULL AS record FROM retention_tombstones
      ORDER BY run_id, state LIMIT ?`, maxRuns + 1).toArray();
    if (rows.length > maxRuns) throw new Error("Recovery inventory exceeds bounded scan");
    const seen = new Set<string>();
    const runs = rows.map(row => {
      if (!safeId.test(row.run_id) || seen.has(row.run_id)) throw new Error("Ambiguous recovery inventory");
      seen.add(row.run_id);
      if (row.state !== "retired") {
        let record: unknown;
        try { record = JSON.parse(row.record ?? ""); } catch { throw new Error("Invalid recovery inventory record"); }
        if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Invalid recovery inventory record");
        const run = record as Record<string, unknown>;
        if (run.runId !== row.run_id || run.project !== project || run.environment !== environment) throw new Error("Recovery inventory scope mismatch");
      }
      return { runId: row.run_id, state: row.state, factsName: scopedFactsName(project, environment, row.run_id) };
    });
    return { scope, catalogName: scopedCatalogName(project, environment), fixtureOperationsName: scope, runs, complete: false as const };
  });
}
