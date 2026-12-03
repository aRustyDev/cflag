import assert from "node:assert/strict";

// This intentionally strands a synthetic admission lease. Run only against an
// isolated rehearsal after its normal run; never attach it to an application.
assert.equal(process.env.CFLAG_RECOVERY_TEST_UNCERTAIN, "1", "set CFLAG_RECOVERY_TEST_UNCERTAIN=1 for this destructive synthetic check");
const worker = process.env.CFLAG_RECOVERY_WORKER_NAME ?? "";
assert.match(worker, /^cflag-recovery-rehearsal-[a-f0-9]{12}$/);
const url = new URL(process.env.CFLAG_RECOVERY_BASE ?? "");
assert.equal(url.protocol, "http:"); assert.equal(url.hostname, "127.0.0.1");
assert(url.port && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password);
async function post(path, body = "{}") {
  const response = await fetch(new URL(path, url), { method: "POST", headers: { "content-type": "application/json" }, body, redirect: "error", signal: AbortSignal.timeout(30_000) });
  return { status: response.status, body: response.ok ? await response.json() : null };
}
const identity = await fetch(new URL("/__rehearsal_identity", url), { redirect: "error", signal: AbortSignal.timeout(10_000) });
assert(identity.ok); assert.equal((await identity.json()).worker, worker);
const initial = (await post("/gate/status")).body;
assert.equal(initial.state, "open"); assert.equal(initial.active, 0);
const before = (await post("/read")).body;
assert.equal(before.run?.environment, "recovery-rehearsal");
assert.equal((await post("/seed", "{bad")).status, 500);
const draining = (await post("/gate/hold")).body;
assert.deepEqual(draining, { state: "draining", generation: initial.generation + 1, active: 1 });
assert.equal((await post("/gate/open", JSON.stringify({ generation: draining.generation }))).body.opened, false);
assert.equal((await post("/gate/restart")).status, 500);
assert.deepEqual((await post("/gate/status")).body, draining);
const outstanding = (await post("/gate/outstanding")).body;
assert.equal(outstanding.operations.length, 1);
assert.match(outstanding.operations[0].id, /^[0-9a-f-]{36}$/);
assert.equal(outstanding.operations[0].kind, "control");
assert.equal(outstanding.next, null);
assert.equal((await post("/checkpoint")).status, 409);
assert.equal((await post("/replay")).status, 503);
assert.deepEqual((await post("/read")).body, before);
console.log(JSON.stringify({ result: "PASS", worker, state: "draining", active: 1, limitation: "Synthetic fixture intentionally remains blocked for review; application Workers were not involved." }));
