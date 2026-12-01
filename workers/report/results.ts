import type { BinaryAggregateV1 } from "../api/facts";
import type { DraftRun } from "../api/admin";
import type { ReportJob } from "../api/jobs";

export const ENGINE_VERSION = "descriptive-v1";

export function engineVersionOrder(version: string): number {
  const match = /^descriptive-v([0-9]+)$/.exec(version);
  return match ? Number(match[1]) : -1;
}

export function makeSnapshot(job: ReportJob, run: DraftRun, aggregate: BinaryAggregateV1, snapshotId: string) {
  const arm = (counts: BinaryAggregateV1["control"]) => ({
    ...counts, immature: counts.assigned - counts.mature,
    rate: counts.mature ? counts.converted / counts.mature : null,
  });
  const control = arm(aggregate.control);
  const treatment = arm(aggregate.treatment);
  return {
    snapshotId, runId: job.runId, policyRevision: job.revision, engineVersion: ENGINE_VERSION,
    phase: job.phase, asOfMs: job.asOfMs, factWatermark: job.watermark!,
    aggregate, control, treatment,
    absoluteLiftPercentagePoints: control.rate === null || treatment.rate === null ? null : (treatment.rate - control.rate) * 100,
    checks: {
      expectedSplit: [0.5, 0.5], launchWarning: run.launchWarning ?? false,
      crossoverSubjects: aggregate.crossoverSubjects,
      minMaturePerArm: run.minMaturePerArm,
      controlMature: control.mature >= run.minMaturePerArm,
      treatmentMature: treatment.mature >= run.minMaturePerArm,
    },
  };
}
export type ReportSnapshot = ReturnType<typeof makeSnapshot>;
