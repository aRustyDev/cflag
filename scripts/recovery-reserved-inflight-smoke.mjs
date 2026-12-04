// Exercises the actual ReportRunner with Node shims and controlled RPCs.
// It does not emulate Workers persistence, RPC transport, or authorization.
import assert from "node:assert/strict";
import reportWorker, { ReportRunner } from "../workers/report/index.ts";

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
    async begin() { return { id: leaseId, generation }; },
    async selectScheduledJob(id, job) { return id === leaseId && job === jobId; },
    async testClaimReservedReport(id, gen, job) {
      if (claimed || id !== leaseId || gen !== generation || job !== jobId) return false;
      claimed = true; return true;
    },
    async finish(id) { assert.equal(id, leaseId); finishes++; return true; },
    async testCompleteReservedReport(id, gen, job) {
      assert.equal(id, leaseId); assert.equal(gen, generation); assert.equal(job, jobId);
      finishes++; return true;
    },
  };
  const env = {
    CFLAG_TEST_FAULTS: true, CFLAG_RECOVERY_TEST_GATE: true,
    CFLAG_ENVIRONMENT: "local", CFLAG_PROJECT: "synthetic",
    RECOVERY_GATE: { getByName: () => gate },
    CATALOG: { getByName: () => ({ claimReport, updateReport, async enqueueReports() {}, async eligibleReports() { return [jobId]; } }) },
    FACTS: { getByName: () => ({ aggregate }) },
  };
  return { runner: new ReportRunner({}, env), env, gate, finishes: () => finishes };
}

// Ordinary and scheduled gated invocations can race a separate runner too.
// An ambiguous claim must leave each invocation's own lease outstanding.
for (const invoke of [
  f => f.runner.run(jobId),
  f => reportWorker.scheduled({ scheduledTime: 1, cron: "* * * * *" }, f.env),
]) {
  const f = fixture({ claimReport: async () => null, aggregate: async () => { throw new Error("unexpected aggregate"); }, updateReport: async () => { throw new Error("unexpected update"); } });
  await assert.rejects(invoke(f), /result uncertain/);
  assert.equal(f.finishes(), 0);
}

// The ordinary non-recovery behavior still treats a declined claim as a no-op.
{
  const f = fixture({ claimReport: async () => null, aggregate: async () => { throw new Error("unexpected aggregate"); }, updateReport: async () => { throw new Error("unexpected update"); } });
  f.env.CFLAG_RECOVERY_TEST_GATE = false;
  await f.runner.run(jobId);
  assert.equal(f.finishes(), 0);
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

// Losing the coordinator's acknowledgement after settlement still propagates
// uncertainty to the caller. A repeated dispatch cannot claim that lease again.
{
  const f = fixture({ claimReport: async () => job, aggregate: async () => ({ schemaVersion: 1 }), updateReport: async () => true });
  let completionAttempts = 0;
  f.gate.testCompleteReservedReport = async () => { completionAttempts++; throw new Error("lost coordinator acknowledgement"); };
  await assert.rejects(f.runner.runReserved(jobId, leaseId, generation), /lost coordinator acknowledgement/);
  assert.equal(completionAttempts, 1);
  await assert.rejects(f.runner.runReserved(jobId, leaseId, generation), /reservation unavailable/);
  assert.equal(completionAttempts, 1);
}
console.log("PASS gated report invocations retain ambiguous, in-flight and lost-completion work (Node shim)");
