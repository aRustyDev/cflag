import type { BinaryAggregateV1 } from "../api/facts";
import type { DraftRun } from "../api/admin";
import type { ReportJob } from "../api/jobs";

export const ENGINE_VERSION = "binary-inference-v1";
export const LEGACY_ENGINE_VERSION = "descriptive-v1";

export function engineVersionOrder(version: string): number {
  const binary = /^binary-inference-v([0-9]+)$/.exec(version);
  if (binary) return 1000000 + Number(binary[1]);
  const descriptive = /^descriptive-v([0-9]+)$/.exec(version);
  return descriptive ? Number(descriptive[1]) : -1;
}

// Sum the symmetric binomial distribution relative to its mode. This avoids
// factorial overflow and remains stable for the pilot's 100,000 facts.
export function exactSrm(control: number, treatment: number): number | null {
  const total = control + treatment;
  if (total === 0) return null;
  const observed = Math.min(control, treatment);
  const mode = Math.floor(total / 2);
  let weight = 1;
  let sum = 1;
  let tail = observed === mode ? 1 : 0;
  for (let k = mode; k > 0; k--) {
    weight *= k / (total - k + 1);
    sum += weight;
    if (k - 1 <= observed) tail += weight;
  }
  const normalizer = total % 2 === 0 ? 2 * sum - 1 : 2 * sum;
  return Math.min(1, 2 * tail / normalizer);
}

function wilson(successes: number, total: number): [number, number] {
  const z = 1.959963984540054;
  const rate = successes / total;
  const denominator = 1 + z * z / total;
  const center = (rate + z * z / (2 * total)) / denominator;
  const margin = z * Math.sqrt(rate * (1 - rate) / total + z * z / (4 * total * total)) / denominator;
  return [center - margin, center + margin];
}

export function makeSnapshot(job: ReportJob, run: DraftRun, aggregate: BinaryAggregateV1, snapshotId: string, engineVersion = ENGINE_VERSION) {
  const arm = (counts: BinaryAggregateV1["control"]) => ({
    ...counts, immature: counts.assigned - counts.mature,
    rate: counts.mature ? counts.converted / counts.mature : null,
  });
  const control = arm(aggregate.control);
  const treatment = arm(aggregate.treatment);
  const checks = {
    expectedSplit: [0.5, 0.5], launchWarning: run.launchWarning ?? false,
    crossoverSubjects: aggregate.crossoverSubjects,
    minMaturePerArm: run.minMaturePerArm,
    controlMature: control.mature >= run.minMaturePerArm,
    treatmentMature: treatment.mature >= run.minMaturePerArm,
  };
  const base = {
    snapshotId, runId: job.runId, policyRevision: job.revision, engineVersion,
    phase: job.phase, asOfMs: job.asOfMs, factWatermark: job.watermark!,
    aggregate, control, treatment,
    absoluteLiftPercentagePoints: control.rate === null || treatment.rate === null ? null : (treatment.rate - control.rate) * 100,
  };
  if (engineVersion === LEGACY_ENGINE_VERSION) return { ...base, checks };
  const srmPValue = exactSrm(control.assigned, treatment.assigned);
  const srmWarning = srmPValue !== null && srmPValue < 0.01;
  const suppressionReasons: string[] = [];
  if (job.phase === "interim") suppressionReasons.push("interim");
  if (!checks.controlMature || !checks.treatmentMature) suppressionReasons.push("insufficient_maturity");
  if (checks.launchWarning) suppressionReasons.push("launch_warning");
  if (srmWarning) suppressionReasons.push("srm");
  if (checks.crossoverSubjects > 0) suppressionReasons.push("crossover");
  let interval95PercentagePoints: { lower: number; upper: number } | null = null;
  if (suppressionReasons.length === 0 && control.rate !== null && treatment.rate !== null) {
    const [controlLow, controlHigh] = wilson(control.converted, control.mature);
    const [treatmentLow, treatmentHigh] = wilson(treatment.converted, treatment.mature);
    const difference = treatment.rate - control.rate;
    interval95PercentagePoints = {
      lower: 100 * (difference - Math.hypot(treatment.rate - treatmentLow, controlHigh - control.rate)),
      upper: 100 * (difference + Math.hypot(treatmentHigh - treatment.rate, control.rate - controlLow)),
    };
  }
  return { ...base, interval95PercentagePoints, checks: { ...checks, srmPValue, srmWarning, suppressionReasons } };
}
export type ReportSnapshot = ReturnType<typeof makeSnapshot>;
