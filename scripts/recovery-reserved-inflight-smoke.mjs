// Exercises the actual ReportRunner with Node shims and controlled RPCs.
// It does not emulate Workers persistence, RPC transport, or authorization.
import assert from "node:assert/strict";
import { ReportRunner } from "../workers/report/index.ts";

const jobId = "00000000-0000-4000-8000-000000000001";
const leaseId = "00000000-0000-4000-8000-000000000002";
const generation = 4;
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture({ claimReport, aggregate, updateReport }) {
  let claimed = false, finishes = 0;
  const gate = {
    async testClaimReservedReport(id, gen, job) {
      if (claimed || id !== leaseId || gen !== generation || job !== jobId) return false;
      claimed = true; return true;
    },
    async finish(id) { assert.equal(id, leaseId); finishes++; return true; },
  };
  const env = {
    CFLAG_TEST_FAULTS: true, CFLAG_RECOVERY_TEST_GATE: true,
    CFLAG_ENVIRONMENT: "local", CFLAG_PROJECT: "synthetic",
    RECOVERY_GATE: { getByName: () => gate },
    CATALOG: { getByName: () => ({ claimReport, updateReport }) },
    FACTS: { getByName: () => ({ aggregate }) },
  };
  return { runner: new ReportRunner({}, env), gate, finishes: () => finishes };
}
const job = { runId: "synthetic", leaseToken: "token", watermark: 1, asOfMs: 1, trigger: "manual", phase: "interim", attempts: 1 };

// A report already running elsewhere is one of several reasons claimReport
// returns null. A reservation cannot use that result as evidence of settlement.
{
  const f = fixture({ claimReport: async () => null, aggregate: async () => { throw new Error("unexpected aggregate"); }, updateReport: async () => { throw new Error("unexpected update"); } });
  await assert.rejects(f.runner.runReserved(jobId, leaseId, generation), /result uncertain/);
  assert.equal(f.finishes(), 0);
  await assert.rejects(f.runner.runReserved(jobId, leaseId, generation), /reservation unavailable/);
  assert.equal(f.finishes(), 0);
}

// A started RPC remains in flight: the reserved lease is not released until
// both aggregation and the completion acknowledgement actually settle.
{
  const entered = deferred(), aggregate = deferred(), completion = deferred();
  const f = fixture({ claimReport: async () => job, aggregate: async () => { entered.resolve(); return aggregate.promise; }, updateReport: async (_id, _token, action) => action === "complete" ? completion.promise : true });
  const dispatch = f.runner.runReserved(jobId, leaseId, generation);
  await entered.promise;
  assert.equal(f.finishes(), 0);
  aggregate.resolve({ schemaVersion: 1 });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(f.finishes(), 0);
  completion.resolve(true);
  await dispatch;
  assert.equal(f.finishes(), 1);
}

// A lost completion acknowledgement leaves the claimed reservation held;
// neither a failure write nor a repeated delivery can prove the first outcome.
{
  const f = fixture({ claimReport: async () => job, aggregate: async () => ({ schemaVersion: 1 }), updateReport: async (_id, _token, action) => { if (action === "complete") throw new Error("lost completion response"); return true; } });
  await assert.rejects(f.runner.runReserved(jobId, leaseId, generation), /result uncertain/);
  assert.equal(f.finishes(), 0);
  await assert.rejects(f.runner.runReserved(jobId, leaseId, generation), /reservation unavailable/);
  assert.equal(f.finishes(), 0);
}
console.log("PASS unclaimed, in-flight and lost-completion report reservations remain conservative (Node shim)");
