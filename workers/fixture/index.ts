import type { Capture } from "../api";
import type { LifecycleAction } from "../api/facts";
import type { RecoveryAdmission } from "../recovery/admission";
import type { AdmissionContext } from "../../packages/recovery-admission";
import { withAdmission } from "../../packages/recovery-admission";
import { productionReleaseHeld } from "../../packages/release-hold";
import type { ReportRunner } from "../report";
import { scopeName } from "../names";
import { assign } from "./assignment";
import { fixtureAction } from "./actions";
import { managedAction, FixtureOperations } from "./managed";
import { pilotRequest } from "./pilot";
import { authorizeApp } from "./access";
import type { JSONWebKeySet } from "jose";
import { evaluate, type RunConfig } from "../../packages/sdk";
export { FixtureOperations };

interface Env {
  CFLAG_CAPTURE_LAG_MS: number;
  FLAGS: Flagship;
  FIXTURE_OPERATIONS: DurableObjectNamespace<FixtureOperations>;
  CFLAG_MANAGED_RUN: RunConfig | null;
  CFLAG_SUBJECT_SECRET: string;
  CFLAG_LOCAL_ADMIN: boolean;
  CFLAG_POC_FIXTURES: boolean;
  CFLAG_ADMIN?: Fetcher;
  CFLAG_CAPTURE_SECOND?: Service<Capture>;
  CFLAG_CAPTURE_UNAUTHORIZED?: Service<Capture>;
  CFLAG_TEST_FAULTS: boolean;
  CFLAG_CAPTURE: Service<Capture>;
  CFLAG_BENCHMARK?: Service<Capture>;
  CFLAG_BENCHMARK_RUN_ID: string;
  CFLAG_BENCHMARK_ISSUER: string;
  CFLAG_BENCHMARK_AUDIENCE: string;
  CFLAG_BENCHMARK_ACTOR: string;
  CFLAG_RECOVERY_TEST_GATE?: boolean;
  CFLAG_PRODUCTION_RELEASE_HOLD?: boolean;
  RECOVERY_GATE?: DurableObjectNamespace<RecoveryAdmission>;
  CFLAG_PROJECT?: string;
  CFLAG_ENVIRONMENT?: string;
  CFLAG_APP_ACCESS_TEST_GATE?: boolean;
  CFLAG_APP_ACCESS_ISSUER?: string;
  CFLAG_APP_ACCESS_AUDIENCE?: string;
  CFLAG_APP_ACCESS_TEST_JWKS?: JSONWebKeySet | null;
  CFLAG_RECOVERY_REPORT?: Service<ReportRunner>;
}

async function admittedAction(request: Request, env: Env, action: () => Promise<Response>): Promise<Response> {
  if (!env.CFLAG_RECOVERY_TEST_GATE) return action();
  if (!env.RECOVERY_GATE || !env.CFLAG_PROJECT || !env.CFLAG_ENVIRONMENT) return new Response("Recovery admission unavailable", { status: 503 });
  const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
  const result = await withAdmission(gate, "control", async () => {
    const response = await action();
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_ENVIRONMENT === "local" && request.headers.get("X-Cflag-Test-Fault") === "recovery-lost-fixture-result") throw new Error("Injected uncertain fixture result");
    return response;
  }, response => response.status >= 200 && response.status < 300);
  return result.admitted ? result.value : new Response("Recovery hold", { status: 503 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (productionReleaseHeld(env)) return new Response("Production release hold", { status: 503 });
    const denied = await authorizeApp(request, env);
    if (denied) return denied;
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__poc/") && !env.CFLAG_POC_FIXTURES && !env.CFLAG_TEST_FAULTS) {
      return new Response("Not found", { status: 404 });
    }
    if (url.pathname.startsWith("/__pilot/")) return pilotRequest(request, env);
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-admission" && request.method === "POST") {
      if (!env.RECOVERY_GATE || !env.CFLAG_PROJECT) return new Response("Test binding unavailable", { status: 503 });
      const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
      const body = await request.json() as { action: string; generation?: number; id?: string; name?: string; token?: string; undo?: string; jobId?: string; runId?: string; revision?: number; after?: string; afterEvidence?: number; limit?: number; context?: AdmissionContext; sequences?: number[]; actor?: string; checkpointId?: string; caseId?: string; cursor?: number; verdict?: "matched" | "missing" | "conflict"; manifest?: unknown; inventory?: unknown };
      if (body.action === "status") return Response.json(await gate.status());
      if (body.action === "hold") return Response.json(await gate.hold());
      if (body.action === "open") return Response.json(await gate.open(body.generation ?? -1));
      if (body.action === "begin") return Response.json(await gate.begin("capture", body.context));
      if (body.action === "finish" && typeof body.id === "string") return Response.json(await gate.finish(body.id));
      if (body.action === "test-complete-retirement" && typeof body.id === "string" && typeof body.runId === "string") return Response.json(await gate.testCompleteRetirement(body.id, body.runId));
      if (body.action === "test-claim-report" && typeof body.id === "string" && typeof body.generation === "number" && typeof body.jobId === "string") return Response.json(await gate.testClaimReservedReport(body.id, body.generation, body.jobId));
      if (body.action === "test-complete-report" && typeof body.id === "string" && typeof body.generation === "number" && typeof body.jobId === "string") return Response.json(await gate.testCompleteReservedReport(body.id, body.generation, body.jobId));
      if (body.action === "select-job" && typeof body.id === "string" && typeof body.jobId === "string") return Response.json(await gate.selectScheduledJob(body.id, body.jobId));
      if (body.action === "outstanding") return Response.json(await gate.outstanding(body.after, body.limit));
      if (body.action === "capture-evidence") return Response.json(await gate.captureEvidence(body.afterEvidence, body.limit));
      if (body.action === "complete-capture" && typeof body.id === "string" && Array.isArray(body.sequences)) return Response.json(await gate.completeCapture(body.id, body.sequences));
      if (body.action === "deferred-catalog") return Response.json(await gate.deferredCatalog());
      if (body.action === "simulate-catalog-alarm") return Response.json(await gate.beginCatalogAlarm());
      if (body.action === "begin-catalog-recovery" && typeof body.generation === "number") return Response.json(await gate.beginCatalogRecovery(body.generation));
      if (body.action === "complete-catalog-recovery" && typeof body.id === "string" && typeof body.revision === "number") return Response.json(await gate.completeCatalogRecovery(body.id, body.revision));
      if (body.action === "test-checkpoint-start" && typeof body.generation === "number" && typeof body.actor === "string") return Response.json(await gate.testStartCheckpoint(body.generation, body.actor, body.inventory));
      if (body.action === "test-checkpoint-seal" && typeof body.generation === "number" && typeof body.id === "string" && typeof body.actor === "string") return Response.json(await gate.testSealCheckpoint(body.generation, body.id, body.manifest, body.actor));
      if (body.action === "test-checkpoint-cancel" && typeof body.generation === "number" && typeof body.id === "string" && typeof body.actor === "string") return Response.json(await gate.testCancelCheckpoint(body.generation, body.id, body.actor));
      if (body.action === "test-recovery-manifest" && typeof body.generation === "number" && typeof body.caseId === "string") return Response.json(await gate.testRecoveryManifest(body.caseId, body.generation));
      if (body.action === "test-claim-restore" && typeof body.generation === "number" && typeof body.caseId === "string" && typeof body.name === "string" && typeof body.actor === "string") return Response.json(await gate.testClaimRestore(body.caseId, body.generation, body.name, body.actor));
      if (body.action === "test-schedule-restore" && typeof body.generation === "number" && typeof body.caseId === "string" && typeof body.name === "string" && typeof body.token === "string" && typeof body.actor === "string") return Response.json(await gate.testMarkRestoreScheduled(body.caseId, body.generation, body.name, body.token, body.undo ?? "", body.actor));
      if (body.action === "test-restore-undo" && typeof body.generation === "number" && typeof body.caseId === "string" && typeof body.name === "string") return Response.json(await gate.testRestoreUndo(body.caseId, body.generation, body.name));
      if (body.action === "test-verify-restore" && typeof body.generation === "number" && typeof body.caseId === "string" && typeof body.name === "string" && typeof body.actor === "string") return Response.json(await gate.testVerifyRestore(body.caseId, body.generation, body.name, body.actor));
      if (body.action === "test-begin-recovery" && typeof body.generation === "number" && typeof body.checkpointId === "string" && typeof body.actor === "string") return Response.json(await gate.testBeginRecovery(body.generation, body.checkpointId, body.actor));
      if (body.action === "test-record-evidence" && typeof body.caseId === "string" && typeof body.generation === "number" && typeof body.cursor === "number" && body.verdict && typeof body.actor === "string") return Response.json(await gate.testRecordEvidence(body.caseId, body.generation, body.cursor, body.verdict, body.actor));
      if (body.action === "test-accept-loss" && typeof body.caseId === "string" && typeof body.generation === "number" && typeof body.cursor === "number" && typeof body.actor === "string") return Response.json(await gate.testAcceptLoss(body.caseId, body.generation, body.cursor, body.actor));
      if (body.action === "test-approve-recovery" && typeof body.caseId === "string" && typeof body.generation === "number" && typeof body.actor === "string") return Response.json(await gate.testApproveRecovery(body.caseId, body.generation, body.actor));
      if (body.action === "test-recovery-status" && typeof body.caseId === "string") return Response.json(await gate.testRecoveryStatus(body.caseId));
      return new Response("Invalid action", { status: 400 });
    }
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-migration" && request.method === "POST") {
      const body = await request.json() as { action?: unknown; value?: unknown };
      if (typeof body.action !== "string" || typeof body.value !== "number") return new Response("Invalid action", { status: 400 });
      return Response.json(await env.CFLAG_CAPTURE.testRecoveryMigration(body.action, body.value));
    }
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-catalog-initialize" && request.method === "POST") {
      return Response.json(await env.CFLAG_CAPTURE.testInitializeRecoveryCatalog());
    }
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-inventory" && request.method === "POST") {
      const body = await request.json() as { generation?: unknown };
      if (typeof body.generation !== "number") return new Response("Invalid generation", { status: 400 });
      return Response.json(await env.CFLAG_CAPTURE.testRecoveryInventory(body.generation));
    }
    if (env.CFLAG_TEST_FAULTS === true && env.CFLAG_RECOVERY_TEST_GATE === true && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-facts-append" && request.method === "POST") {
      const body = await request.json() as { runId?: unknown; events?: unknown; fault?: unknown };
      if (typeof body.runId !== "string" || !Array.isArray(body.events) || (body.fault !== undefined && body.fault !== "delay-after-admission" && body.fault !== "fail-after-sync")) return new Response("Invalid request", { status: 400 });
      try { return Response.json(await env.CFLAG_CAPTURE.testRecoveryAppend(body.runId, body.events, body.fault)); }
      catch { return new Response("Facts append unavailable", { status: 503 }); }
    }
    if (env.CFLAG_TEST_FAULTS === true && env.CFLAG_RECOVERY_TEST_GATE === true && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-facts-lifecycle" && request.method === "POST") {
      const body = await request.json() as { runId?: unknown; action?: unknown; revision?: unknown; operationId?: unknown; fault?: unknown };
      if (typeof body.runId !== "string" || !["pause", "resume", "stop", "rollback"].includes(body.action as string) || !Number.isSafeInteger(body.revision) || typeof body.operationId !== "string" || (body.fault !== undefined && body.fault !== "delay-after-admission" && body.fault !== "fail-after-sync")) return new Response("Invalid request", { status: 400 });
      try { return Response.json(await env.CFLAG_CAPTURE.testRecoveryLifecycle(body.runId, body.action as LifecycleAction, body.revision as number, body.operationId, body.fault)); }
      catch { return new Response("Lifecycle unavailable", { status: 503 }); }
    }
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-facts-watermark" && request.method === "POST") {
      const body = await request.json() as { runId?: unknown; final?: unknown; fault?: unknown };
      if (typeof body.runId !== "string" || typeof body.final !== "boolean" || (body.fault !== undefined && body.fault !== "delay-after-admission" && body.fault !== "fail-after-sync")) return new Response("Invalid request", { status: 400 });
      try { return Response.json(await env.CFLAG_CAPTURE.testRecoveryWatermark(body.runId, body.final, body.fault)); }
      catch { return new Response("Watermark unavailable", { status: 503 }); }
    }
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-facts-initialize" && request.method === "POST") {
      const body = await request.json() as { runId?: unknown };
      if (typeof body.runId !== "string") return new Response("Invalid run", { status: 400 });
      return Response.json(await env.CFLAG_CAPTURE.testInitializeRecoveryFacts(body.runId));
    }
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-fixture-initialize" && request.method === "POST") {
      if (!env.CFLAG_PROJECT) return new Response("Test binding unavailable", { status: 503 });
      return Response.json(await env.FIXTURE_OPERATIONS.getByName(scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT)).testInitializeRecoveryFixture());
    }
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-report" && request.method === "POST") {
      if (!env.CFLAG_RECOVERY_REPORT) return new Response("Test binding unavailable", { status: 503 });
      const body = await request.json() as { jobId?: unknown };
      if (typeof body.jobId !== "string") return new Response("Invalid job", { status: 400 });
      try { await env.CFLAG_RECOVERY_REPORT.run(body.jobId); return Response.json({ ok: true }); }
      catch { return new Response("Report failed", { status: 503 }); }
    }
    if (env.CFLAG_TEST_FAULTS && env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_ENVIRONMENT === "local" && url.pathname === "/__poc/recovery-report-reserved" && request.method === "POST") {
      if (!env.CFLAG_RECOVERY_REPORT) return new Response("Test binding unavailable", { status: 503 });
      const body = await request.json() as { jobId?: unknown; id?: unknown; generation?: unknown };
      if (typeof body.jobId !== "string" || typeof body.id !== "string" || typeof body.generation !== "number") return new Response("Invalid request", { status: 400 });
      try { await env.CFLAG_RECOVERY_REPORT.runReserved(body.jobId, body.id, body.generation); return Response.json({ ok: true }); }
      catch { return new Response("Recovery report reservation unavailable", { status: 503 }); }
    }
    if (env.CFLAG_TEST_FAULTS && url.pathname === "/__poc/report-test" && request.method === "POST") {
      const body = await request.json() as { action: string; id: string; token?: string; value?: number };
      return Response.json(await env.CFLAG_CAPTURE.testReport(body.action, body.id, body.token, body.value));
    }
    if (env.CFLAG_TEST_FAULTS && url.pathname === "/__poc/lifecycle-gate" && request.method === "POST") {
      const body = await request.json() as { runId: string; action: LifecycleAction; revision: number; operationId: string };
      return Response.json(await env.CFLAG_CAPTURE.testLifecycleGate(body.runId, body.action, body.revision, body.operationId));
    }
    if (env.CFLAG_TEST_FAULTS && url.pathname === "/__poc/setup-ledger" && request.method === "POST") {
      const body = await request.json() as { runId: string };
      await env.CFLAG_CAPTURE.setupFixture(body.runId);
      return Response.json({ ok: true });
    }
    if (env.CFLAG_TEST_FAULTS && url.pathname === "/__poc/retire-test" && request.method === "POST") {
      const body = await request.json() as { runId: string; store: string; project: string; environment: string };
      if (body.store === "facts") return Response.json(await env.CFLAG_CAPTURE.testRetireFacts(body.runId));
      if (body.store === "operations") return Response.json(await env.FIXTURE_OPERATIONS.getByName(`${body.project}/${body.environment}`).retire(body.runId));
      if (body.store === "inspect") return Response.json(await env.FIXTURE_OPERATIONS.getByName(`${body.project}/${body.environment}`).isRetired(body.runId));
      return new Response("Invalid store", { status: 400 });
    }
    if (env.CFLAG_TEST_FAULTS && url.pathname === "/__poc/capture-second" && request.method === "POST") {
      if (!env.CFLAG_CAPTURE_SECOND) return new Response("Test binding unavailable", { status: 503 });
      const body = await request.json() as { runId: string; events: unknown };
      return Response.json(await env.CFLAG_CAPTURE_SECOND.append(body.runId, body.events));
    }
    if (env.CFLAG_TEST_FAULTS && url.pathname === "/__poc/capture-unauthorized" && request.method === "POST") {
      if (!env.CFLAG_CAPTURE_UNAUTHORIZED) return new Response("Test binding unavailable", { status: 503 });
      const body = await request.json() as { runId: string; events: unknown };
      return Response.json(await env.CFLAG_CAPTURE_UNAUTHORIZED.append(body.runId, body.events));
    }
    if (env.CFLAG_LOCAL_ADMIN && url.pathname.startsWith("/v1/")) {
      if (!env.CFLAG_ADMIN) return new Response("Admin binding unavailable", { status: 503 });
      const response = await env.CFLAG_ADMIN.fetch(request);
      if (env.CFLAG_TEST_FAULTS && request.headers.get("X-Cflag-Test-Fault") === "lost-reply" && response.status === 201) return new Response("Injected lost reply", { status: 503 });
      return response;
    }
    if (env.CFLAG_TEST_FAULTS && request.method === "POST" && url.pathname === "/__managed/evaluate" && env.CFLAG_MANAGED_RUN) {
      const body = await request.json() as { userId?: string };
      return Response.json(await evaluate(env.FLAGS, env.CFLAG_MANAGED_RUN, env.CFLAG_SUBJECT_SECRET, body.userId));
    }
    if (request.method === "POST" && url.pathname === "/__managed/experience") return admittedAction(request, env, () => managedAction(request, env, "experience"));
    if (request.method === "POST" && url.pathname === "/__managed/conversion") return admittedAction(request, env, () => managedAction(request, env, "conversion"));
    if (request.method === "POST" && url.pathname === "/__poc/experience") return admittedAction(request, env, () => fixtureAction(request, env, "experience"));
    if (request.method === "POST" && url.pathname === "/__poc/conversion") return admittedAction(request, env, () => fixtureAction(request, env, "conversion"));
    const managedAggregate = env.CFLAG_TEST_FAULTS && url.pathname === "/__poc/managed-aggregate";
    if ((url.pathname === "/__poc/aggregate" || managedAggregate) && request.method === "POST") {
      let input: unknown;
      try { input = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
      if (typeof input !== "object" || input === null || !("runId" in input) || typeof input.runId !== "string" || !("asOfMs" in input) || typeof input.asOfMs !== "number" || !("maxSequence" in input) || typeof input.maxSequence !== "number") return new Response("Invalid request", { status: 400 });
      const result = await (managedAggregate
        ? env.CFLAG_CAPTURE.testManagedAggregate(input.runId, input.asOfMs, input.maxSequence)
        : env.CFLAG_CAPTURE.aggregateSmoke(input.runId, input.asOfMs, input.maxSequence));
      return Response.json(result, { status: result.ok ? 200 : result.error === "unknown_run" ? 404 : 400 });
    }
    if (env.CFLAG_TEST_FAULTS && url.pathname === "/__poc/capture" && request.method === "POST") {
      let input: unknown;
      try { input = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
      if (typeof input !== "object" || input === null || !("runId" in input) || typeof input.runId !== "string" || !("events" in input)) return new Response("Invalid request", { status: 400 });
      const fault = "fault" in input ? input.fault : undefined;
      try {
        const testTime = "testReceiptTime" in input && typeof input.testReceiptTime === "number" ? input.testReceiptTime : undefined;
        const evidenceFault = fault === "before-evidence" || fault === "after-evidence" ? fault : undefined;
        const result = await env.CFLAG_CAPTURE.append(input.runId, input.events, fault === "before_commit", testTime, evidenceFault);
        if (fault === "lost_reply") return new Response("Injected lost reply", { status: 503 });
        const status = result.ok ? 200 : result.error === "unknown_run" ? 404 : result.error === "conflict" ? 409 : 400;
        return Response.json(result, { status });
      } catch {
        return new Response("Capture failed", { status: 503 });
      }
    }
    if (url.pathname === "/__poc/assignment" && request.method === "POST") {
      const input: unknown = await request.json();
      if (typeof input !== "object" || input === null || !("coveragePct" in input) || (input.coveragePct !== 100 && input.coveragePct !== 40)) {
        return new Response("Invalid coverage", { status: 400 });
      }
      const userId = "userId" in input && typeof input.userId === "string" ? input.userId : undefined;
      return Response.json(await assign(env.FLAGS, userId, input.coveragePct));
    }
    if (url.pathname !== "/__poc/smoke") return new Response("Not found", { status: 404 });
    if (request.method === "POST") {
      const body: unknown = await request.json();
      if (typeof body !== "object" || body === null || !("marker" in body) || typeof body.marker !== "string") {
        return new Response("Invalid marker", { status: 400 });
      }
      await env.CFLAG_CAPTURE.writeSmoke(body.marker);
      return Response.json({ ok: true });
    }
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    const flag = await env.FLAGS.getObjectDetails("cflag-bootstrap", { state: "missing" });
    return Response.json({ flag, storage: await env.CFLAG_CAPTURE.readSmoke() });
  },
} satisfies ExportedHandler<Env>;
