import { WorkerEntrypoint } from "cloudflare:workers";
import { scopeName } from "../names.ts";
import type { AdmissionContext, AdmissionKind, AdmissionLease } from "../../packages/recovery-admission";
import type { RecoveryAdmission } from "./admission";

interface TrafficEnv {
  RECOVERY_COORDINATOR: DurableObjectNamespace<RecoveryAdmission>;
  CFLAG_PROJECT: string;
  CFLAG_ENVIRONMENT: string;
}

/**
 * Experimental service surface for trusted traffic Workers. The coordinator
 * binding must not also be exposed to those Workers. This surface deliberately
 * has no hold, open, inspection, resolution, or recovery-decision methods.
 * Completion is still a caller assertion; this is not an authorization system.
 */
export class RecoveryTraffic extends WorkerEntrypoint<TrafficEnv> {
  #gate(): DurableObjectStub<RecoveryAdmission> {
    return this.env.RECOVERY_COORDINATOR.getByName("recovery/" + scopeName(this.env.CFLAG_PROJECT, this.env.CFLAG_ENVIRONMENT));
  }

  async begin(kind: AdmissionKind, context?: AdmissionContext): Promise<AdmissionLease | null> {
    return this.#gate().begin(kind, context);
  }

  async finish(id: string): Promise<boolean> {
    return this.#gate().finish(id);
  }

  async completeCapture(id: string, sequences: number[]): Promise<boolean> {
    return this.#gate().completeCapture(id, sequences);
  }

  async selectScheduledJob(id: string, jobId: string): Promise<boolean> {
    return this.#gate().selectScheduledJob(id, jobId);
  }

  async beginCatalogAlarm(): Promise<AdmissionLease | null> {
    return this.#gate().beginCatalogAlarm();
  }
}
