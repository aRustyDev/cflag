// Runs the actual TypeScript classes with Node class shims, not Workers runtime.
// node --no-warnings --experimental-loader ./scripts/facts-fixture-hold-loader.mjs scripts/facts-fixture-hold-smoke.mjs
import assert from "node:assert/strict";
import { ExperimentFacts } from "../workers/api/facts.ts";
import { FixtureOperations } from "../workers/fixture/managed.ts";

for (const ObjectClass of [ExperimentFacts, FixtureOperations]) {
  const methods = Object.getOwnPropertyNames(ObjectClass.prototype).filter(name => name !== "constructor");
  assert(methods.length > 0);
  for (const hold of [true, undefined, null, "false"]) {
    const storage = new Proxy({}, { get(_target, name) { throw new Error(`Unexpected storage access: ${String(name)}`); } });
    const object = new ObjectClass({ storage }, { CFLAG_ENVIRONMENT: "production", CFLAG_PRODUCTION_RELEASE_HOLD: hold });
    for (const method of methods) await assert.rejects(async () => object[method](), /Production release hold/, `${ObjectClass.name}.${method} must reject before storage`);
  }
  for (const environment of ["local", "staging"]) {
    let statements = 0;
    new ObjectClass({ storage: { sql: { exec() { statements++; } } } }, { CFLAG_ENVIRONMENT: environment });
    assert(statements > 0, `${ObjectClass.name} must initialize normally in ${environment}`);
  }
}
console.log("PASS facts and fixture constructors and every prototype RPC reject before storage under production hold (Node shim)");
