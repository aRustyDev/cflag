// Node shim check; not a test of hosted Durable Object scheduling or RPC.
import assert from "node:assert/strict";
import { ExperimentCatalog } from "../workers/api/index.ts";

for (const hold of [true, undefined, null, "false"]) {
  const alarms = [];
  let failAlarm = false;
  let failRead = false;
  let newerAlarm = null;
  const storage = new Proxy({ async getAlarm() { if (failRead) throw new Error("synthetic alarm read failure"); return newerAlarm; }, async setAlarm(when) { if (failAlarm) throw new Error("synthetic alarm failure"); alarms.push(when); } }, {
    get(target, key) { if (key in target) return target[key]; throw new Error(`Unexpected storage access: ${String(key)}`); },
  });
  const ctx = { storage, blockConcurrencyWhile() { throw new Error("constructor must not initialize"); } };
  const catalog = new ExperimentCatalog(ctx, { CFLAG_ENVIRONMENT: "production", CFLAG_PRODUCTION_RELEASE_HOLD: hold });
  const methods = new Set();
  for (let p = Object.getPrototypeOf(catalog); p && p.constructor.name !== "DurableObject"; p = Object.getPrototypeOf(p)) {
    for (const name of Object.getOwnPropertyNames(p)) if (name !== "constructor" && name !== "alarm" && typeof catalog[name] === "function" && !name.startsWith("#")) methods.add(name);
  }
  assert(methods.has("writeMarker") && methods.has("readMarker") && methods.has("getDraft") && methods.has("setGrant") && methods.has("claimReport"));
  for (const name of methods) await assert.rejects(async () => catalog[name](), /Production release hold/, `${name} must reject before storage`);
  const before = Date.now(); await catalog.alarm();
  assert.equal(alarms.length, 1); assert(alarms[0] >= before + 60_000 && alarms[0] <= Date.now() + 60_000);
  newerAlarm = before + 120_000;
  await catalog.alarm();
  assert.equal(alarms.length, 1, "a newer scheduled alarm must not be overwritten");
  failRead = true;
  await assert.rejects(catalog.alarm(), /synthetic alarm read failure/, "an uncertain alarm read must propagate");
  assert.equal(alarms.length, 1, "a failed read must not replace a potentially newer alarm");
  failRead = false; newerAlarm = null;
  failAlarm = true;
  await assert.rejects(catalog.alarm(), /synthetic alarm failure/, "rearm failure must propagate");
}
console.log("PASS catalog constructor and public RPC hold; alarm rearm and failure propagation (Node shim)");
