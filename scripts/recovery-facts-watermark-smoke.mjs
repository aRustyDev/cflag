// Node shim of the actual direct DO method; not Workers RPC or persistence.
import assert from "node:assert/strict";
import { ExperimentFacts } from "../workers/api/facts.ts";

function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}
function fixture() {
  let open = true, count = 0, watermark = null, sync = async () => {}, finish = async () => true;
  const active = new Map(), objectId = "a".repeat(64);
  const gate = {
    async begin(kind, context) {
      assert.equal(kind, "report");
      assert.equal(context.type, "facts-watermark"); assert.equal(context.objectId, objectId);
      assert.equal(typeof context.final, "boolean");
      if (!open) return null;
      const id = `lease-${++count}`; active.set(id, context); return { id, generation: 0 };
    },
    async finish(id) { if (!await finish()) return false; return active.delete(id); },
  };
  const storage = {
    transactionSync(fn) { return fn(); },
    sql: { exec(query, value) {
      if (query.includes("SELECT contract")) return { toArray: () => [{ contract: JSON.stringify({ endsAtMs: 0, attributionMs: 0, deliveryGraceMs: 0 }) }] };
      if (query.includes("SELECT watermark")) return { toArray: () => watermark === null ? [] : [{ watermark }] };
      if (query.includes("COALESCE(MAX(seq)")) return { one: () => ({ seq: 7 }) };
      if (query.includes("INSERT INTO final_receipt_gate")) { watermark = value; return {}; }
      throw new Error(`Unexpected query: ${query}`);
    } },
    async sync() { await sync(); },
  };
  const env = { CFLAG_ENVIRONMENT: "local", CFLAG_PROJECT: "fixture", CFLAG_RECOVERY_TEST_GATE: true, RECOVERY_GATE: { getByName: () => gate } };
  return { object: new ExperimentFacts({ storage, id: { toString: () => objectId } }, env), env, active,
    hold() { open = false; }, get watermark() { return watermark; },
    setSync(fn) { sync = fn; }, setFinish(fn) { finish = fn; } };
}
{
  const f = fixture(); f.hold();
  await assert.rejects(f.object.watermark(true), /Recovery hold/);
  await assert.rejects(f.object.watermark(false), /Recovery hold/);
  assert.equal(f.watermark, null); assert.equal(f.active.size, 0);
}
{
  const f = fixture(), entered = deferred(), settled = deferred();
  f.setSync(async () => { entered.resolve(); await settled.promise; });
  const call = f.object.watermark(true); await entered.promise; f.hold();
  assert.equal(f.watermark, 7); assert.equal(f.active.size, 1);
  assert.equal([...f.active.values()][0].final, true);
  await assert.rejects(f.object.watermark(true), /Recovery hold/);
  settled.resolve(); assert.equal(await call, 7); assert.equal(f.active.size, 0);
}
{
  const f = fixture(); assert.equal(await f.object.watermark(false), 7);
  assert.equal(f.watermark, null); assert.equal(f.active.size, 0);
}
{
  const f = fixture(); f.setSync(async () => { throw new Error("lost storage confirmation"); });
  await assert.rejects(f.object.watermark(true), /lost storage confirmation/);
  assert.equal(f.active.size, 1);
}
{
  const f = fixture(); f.setFinish(async () => false);
  await assert.rejects(f.object.watermark(true), /lease was not released/);
  assert.equal(f.active.size, 1);
}
{
  const f = fixture(); delete f.env.RECOVERY_GATE;
  await assert.rejects(f.object.watermark(true), /Recovery admission unavailable/);
  assert.equal(f.watermark, null);
}
{
  const f = fixture(); await assert.rejects(f.object.watermark("true"), /Invalid watermark request/);
  assert.equal(f.watermark, null); assert.equal(f.active.size, 0);
}
{
  const f = fixture();
  await assert.rejects(f.object.testRecoveryWatermark(true, "fail-after-sync"), /Recovery test unavailable/);
  f.env.CFLAG_TEST_FAULTS = true; f.env.CFLAG_ENVIRONMENT = "staging";
  await assert.rejects(f.object.testRecoveryWatermark(true, "fail-after-sync"), /Recovery test unavailable/);
  f.env.CFLAG_ENVIRONMENT = "local";
  await assert.rejects(f.object.testRecoveryWatermark(true, "unknown"), /Recovery test unavailable/);
  await assert.rejects(f.object.testRecoveryWatermark(true, "fail-after-sync"), /Injected uncertain watermark result/);
  assert.equal(f.watermark, 7); assert.equal(f.active.size, 1);
}
{
  const f = fixture(); f.env.CFLAG_RECOVERY_TEST_GATE = false;
  assert.equal(await f.object.watermark(false), 7); assert.equal(f.watermark, null);
  assert.equal(await f.object.watermark(true), 7); assert.equal(f.active.size, 0);
}
console.log("PASS direct fact watermark admission holds through storage confirmation (Node shim)");
