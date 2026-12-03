import assert from "node:assert/strict";

// Only a new, isolated, route-free synthetic rehearsal Worker is allowed.
// The explicitly finished leases represent observed synthetic completions;
// this script does not reconcile real operations or application state.
assert.equal(process.env.CFLAG_RECOVERY_TEST_COORDINATED, "1");
const worker = process.env.CFLAG_RECOVERY_WORKER_NAME ?? "";
assert.match(worker, /^cflag-recovery-rehearsal-[a-f0-9]{12}$/);
const url = new URL(process.env.CFLAG_RECOVERY_BASE ?? "");
assert.equal(url.protocol, "http:");
assert.equal(url.hostname, "127.0.0.1");
assert(url.port && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password);
const identity = await fetch(new URL("/__rehearsal_identity", url), { redirect: "error", signal: AbortSignal.timeout(10_000) });
assert(identity.ok);
assert.equal((await identity.json()).worker, worker);
async function post(path, data = {}) {
  const response = await fetch(new URL(path, url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data), redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return response.json();
}
assert.deepEqual(await post("/gate/status"), { state: "held", generation: 0, active: 0 }, "refusing an already used fixture");
assert.equal((await post("/gate/open", { generation: 0 })).opened, true);
const kinds = ["control", "capture", "report"];
const leases = await Promise.all(kinds.map(kind => post("/gate/begin-kind", { kind })));
assert(leases.every(({ operation }) => operation && operation.generation === 0));
assert.equal(new Set(leases.map(({ operation }) => operation.id)).size, 3);
assert.deepEqual(await post("/gate/hold"), { state: "draining", generation: 1, active: 3 });
for (const kind of kinds) assert.equal((await post("/gate/begin-kind", { kind })).operation, null);
assert.equal((await post("/gate/open", { generation: 1 })).opened, false);
const restart = await fetch(new URL("/gate/restart", url), { method: "POST", headers: { "content-type": "application/json" }, body: "{}", redirect: "error", signal: AbortSignal.timeout(30_000) });
assert.equal(restart.status, 500);
assert.deepEqual(await post("/gate/status"), { state: "draining", generation: 1, active: 3 });
const outstanding = await post("/gate/outstanding");
assert.equal(outstanding.next, null);
assert.deepEqual(outstanding.operations.map(item => item.kind).sort(), [...kinds].sort());
assert.deepEqual(new Set(outstanding.operations.map(item => item.id)), new Set(leases.map(({ operation }) => operation.id)));
for (const [index, { operation }] of leases.entries()) {
  assert.equal((await post("/gate/finish", { id: operation.id })).finished, true);
  if (index < leases.length - 1) {
    assert.equal((await post("/gate/open", { generation: 1 })).opened, false);
    for (const kind of kinds) assert.equal((await post("/gate/begin-kind", { kind })).operation, null);
  }
}
assert.deepEqual(await post("/gate/status"), { state: "held", generation: 1, active: 0 });
assert.equal((await post("/gate/open", { generation: 0 })).opened, false);
assert.equal((await post("/gate/open", { generation: 1 })).opened, true);
assert.deepEqual(await post("/gate/hold"), { state: "held", generation: 2, active: 0 });
console.log(JSON.stringify({ result: "PASS", worker, kinds, restarted: true, finalState: "held", limitation: "Synthetic coordinator leases only; no application requests, external effects, production authorization or recovery target qualification." }));
