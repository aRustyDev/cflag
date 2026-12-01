import assert from "node:assert/strict";
import { exactSrm, makeSnapshot } from "../workers/report/results.ts";

// Independent values from SciPy 1.18.1 binomtest and statsmodels 0.15.0
// confint_proportions_2indep(method="newcomb").
for (const [control, treatment, expected] of [
  [0, 0, null], [0, 8, 0.0078125], [1, 9, 0.021484375],
  [2, 10, 0.03857421875], [50, 50, 1],
  [49500, 50500, 0.0015823598788515156], [49000, 51000, 2.588716038346894e-10],
]) {
  const actual = exactSrm(control, treatment);
  if (expected === null) assert.equal(actual, null);
  else assert(Math.abs(actual - expected) < 1e-12, `${control}/${treatment}: ${actual}`);
}
const run = { minMaturePerArm: 100, launchWarning: false };
const job = { runId: "fixture", revision: 1, phase: "final", asOfMs: 1, watermark: 0 };
const aggregate = (cc, cn, tc, tn) => ({ schemaVersion: 1,
  control: { assigned: 200, mature: cn, converted: cc },
  treatment: { assigned: 200, mature: tn, converted: tc }, crossoverSubjects: 0 });
for (const [cc, cn, tc, tn, low, high] of [
  [50, 100, 60, 100, -3.730210321546354, 23.212305420266283],
  [0, 100, 0, 100, -3.699349820698569, 3.699349820698569],
  [0, 100, 100, 100, 94.7683293116056, 100],
  [100, 100, 100, 100, -3.699349820698572, 3.699349820698572],
  [16, 110, 22, 140, -8.136708466804517, 9.950386708981407],
]) {
  const snapshot = makeSnapshot(job, run, aggregate(cc, cn, tc, tn), "snapshot");
  assert(Math.abs(snapshot.interval95PercentagePoints.lower - low) < 1e-8);
  assert(Math.abs(snapshot.interval95PercentagePoints.upper - high) < 1e-8);
}
const snapshot = (changes = {}, runChanges = {}, jobChanges = {}) => makeSnapshot({ ...job, ...jobChanges }, { ...run, ...runChanges }, { ...aggregate(50, 100, 60, 100), ...changes }, "snapshot");
const empty = snapshot({ control: { assigned: 0, mature: 0, converted: 0 }, treatment: { assigned: 0, mature: 0, converted: 0 } });
assert.equal(empty.control.rate, null);
assert.equal(empty.treatment.rate, null);
assert.equal(empty.absoluteLiftPercentagePoints, null);
assert.equal(empty.checks.srmPValue, null);
assert.equal(empty.interval95PercentagePoints, null);
for (const [result, reason] of [
  [snapshot({}, {}, { phase: "interim" }), "interim"],
  [snapshot({ control: { assigned: 200, mature: 99, converted: 50 } }), "insufficient_maturity"],
  [snapshot({}, { launchWarning: true }), "launch_warning"],
  [snapshot({ control: { assigned: 400, mature: 100, converted: 50 } }), "srm"],
  [snapshot({ crossoverSubjects: 1 }), "crossover"],
]) {
  assert.equal(result.interval95PercentagePoints, null);
  assert(result.checks.suppressionReasons.includes(reason));
}
assert(snapshot({}, { minMaturePerArm: 99 }).interval95PercentagePoints);
assert.equal(snapshot({}, { minMaturePerArm: 101 }).interval95PercentagePoints, null);
assert.equal(snapshot().absoluteLiftPercentagePoints, (0.6 - 0.5) * 100);
console.log("PASS independent SRM and Newcombe vectors, rates, lift, maturity, and suppression gates");
