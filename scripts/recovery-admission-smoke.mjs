import assert from "node:assert/strict";
import { withAdmission } from "../packages/recovery-admission/index.ts";

class Gate {
  open = true;
  active = new Set();
  releases = 0;
  async begin(kind) {
    assert(["capture", "control", "report"].includes(kind));
    if (!this.open) return null;
    const id = `lease-${this.active.size + this.releases + 1}`;
    this.active.add(id); return { id, generation: 1 };
  }
  async finish(id) {
    this.releases++;
    return this.active.delete(id);
  }
}
const known = value => value.status < 500;
const gate = new Gate();
let called = false;
gate.open = false;
assert.deepEqual(await withAdmission(gate, "capture", async () => { called = true; }, () => true), { admitted: false });
assert.equal(called, false); assert.equal(gate.active.size, 0);
gate.open = true;
let observedLease;
const ok = await withAdmission(gate, "control", async lease => { observedLease = lease; return { status: 200 }; }, known);
assert.equal(ok.admitted, true); assert.equal(ok.retained, false); assert.equal(gate.active.size, 0);
assert.equal(observedLease.generation, 1); assert.match(observedLease.id, /^lease-/);
const uncertain = await withAdmission(gate, "capture", async () => ({ status: 503 }), known);
assert.equal(uncertain.admitted, true); assert.equal(uncertain.retained, true); assert.equal(gate.active.size, 1);
await assert.rejects(() => withAdmission(gate, "report", async () => { throw new Error("uncertain RPC"); }, () => true), /uncertain RPC/);
assert.equal(gate.active.size, 2);
await assert.rejects(() => withAdmission(gate, "control", async () => ({ status: 200 }), () => { throw new Error("unknown outcome"); }), /unknown outcome/);
assert.equal(gate.active.size, 3);
await assert.rejects(() => withAdmission({ begin: async () => { throw new Error("gate unavailable"); }, finish: async () => true }, "capture", async () => { called = true; }, () => true), /gate unavailable/);
assert.equal(called, false);
await assert.rejects(() => withAdmission({ begin: async () => ({ id: "lost", generation: 1 }), finish: async () => false }, "report", async () => ({ status: 200 }), known), /lease was not released/);
console.log("PASS admission denies held work and retains leases for uncertain outcomes");
