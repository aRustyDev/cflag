import { createRemoteJWKSet, createLocalJWKSet, customFetch, errors, jwtVerify, type JSONWebKeySet } from "jose";
import { factContract, type ExperimentCatalog } from "./index";
import type { ExperimentFacts } from "./facts";
import { publish, definition, digest } from "./publish";
import { control } from "./control";
import type { LifecycleAction } from "./facts";
import { emitDiagnostic } from "../../packages/diagnostics";
import type { ReportRunner } from "../report";
import type { FixtureOperations } from "../fixture/managed";
import { scopeName, scopedCatalogName, scopedFactsName } from "../names";
import type { RecoveryAdmission } from "../recovery/admission";

export interface AdminEnv {
  CATALOG: DurableObjectNamespace<ExperimentCatalog>;
  FACTS: DurableObjectNamespace<ExperimentFacts>;
  FIXTURE_OPERATIONS: DurableObjectNamespace<FixtureOperations>;
  FLAGSHIP_ACCOUNT_ID: string;
  FLAGSHIP_APP_ID: string;
  FLAGSHIP_API_TOKEN: string;
  FLAGSHIP_TEST_ORIGIN: string;
  CFLAG_PROJECT: string;
  CFLAG_ENVIRONMENT: string;
  ACCESS_ISSUER: string;
  ACCESS_AUDIENCE: string;
  CFLAG_ADMIN_ACTORS: string[];
  CFLAG_AUTHORITY_BOOTSTRAP: string;
  CFLAG_AUTHORITY_ENABLED: boolean;
  REPORT_RUNNER: Service<ReportRunner>;
  CFLAG_TEST_FAULTS: boolean;
  CFLAG_RETENTION_ENABLED: boolean;
  CFLAG_TEST_JWKS: JSONWebKeySet | null;
  CFLAG_RECOVERY_TEST_GATE?: boolean;
  RECOVERY_GATE?: DurableObjectNamespace<RecoveryAdmission>;
}

interface DraftInput {
  flagKey: string;
  startsAtMs: number;
  endsAtMs: number;
  coveragePct: number;
  conversionEvent: string;
  attributionMs: number;
  deliveryGraceMs: number;
  minMaturePerArm: number;
}
export interface DraftRun extends DraftInput {
  runId: string;
  revision: number;
  project: string;
  environment: string;
  outcomesEndAtMs: number;
  finalizeAtMs: number;
  publicationState: "draft" | "publishing" | "confirmed" | "conflict";
  desiredPolicy: { digest: string; appId: string } | null;
  confirmedPolicy: { digest: string; appId: string } | null;
  launchWarning?: boolean;
  ledgerInitialized?: boolean;
  lifecycle?: { state: "closed"; revision: number; closedAtMs: number } | { state: "active" | "paused" | "stopped" | "rolled_back"; revision: number; boundaryMs: number };
}

function normalize(value: unknown): DraftInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const allowed = ["flagKey", "startsAtMs", "endsAtMs", "coveragePct", "conversionEvent", "attributionMs", "deliveryGraceMs", "minMaturePerArm"];
  if (Object.keys(body).some((key) => !allowed.includes(key))) return null;
  const input = {
    flagKey: body.flagKey,
    startsAtMs: body.startsAtMs,
    endsAtMs: body.endsAtMs,
    coveragePct: body.coveragePct ?? 100,
    conversionEvent: body.conversionEvent,
    attributionMs: body.attributionMs ?? 86400000,
    deliveryGraceMs: body.deliveryGraceMs ?? 3600000,
    minMaturePerArm: body.minMaturePerArm ?? 100,
  };
  if (typeof input.flagKey !== "string" || !input.flagKey || input.flagKey.length > 64 || /[^A-Za-z0-9_-]/.test(input.flagKey)) return null;
  if (typeof input.conversionEvent !== "string" || !input.conversionEvent.trim()) return null;
  if (![input.startsAtMs, input.endsAtMs, input.coveragePct, input.attributionMs, input.deliveryGraceMs, input.minMaturePerArm].every(Number.isSafeInteger)) return null;
  const run = input as DraftInput;
  if (run.startsAtMs < 0 || run.endsAtMs <= run.startsAtMs || run.attributionMs <= 0 || run.deliveryGraceMs <= 0 || run.minMaturePerArm <= 0 || run.coveragePct < 2 || run.coveragePct > 100 || run.coveragePct % 2 !== 0) return null;
  if (!Number.isSafeInteger(run.endsAtMs + run.attributionMs + run.deliveryGraceMs)) return null;
  return run;
}

function reply(data: unknown, status: number): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

const issuerKeys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

class SigningKeysUnavailable extends Error {}

function accessKeys(issuer: string) {
  let resolver = issuerKeys.get(issuer);
  if (!resolver) {
    resolver = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), {
      [customFetch]: async (url, options) => {
        try {
          const response = await fetch(url, options);
          if (response.status !== 200) throw new Error("Signing key endpoint unavailable");
          return response;
        } catch (cause) {
          throw new SigningKeysUnavailable("Could not fetch Access signing keys", { cause });
        }
      },
    });
    issuerKeys.set(issuer, resolver);
  }
  return resolver;
}

export async function handleAdmin(request: Request, env: AdminEnv, ctx: ExecutionContext): Promise<Response> {
  let actor: string;
  const localKeys = env.CFLAG_TEST_FAULTS && env.CFLAG_TEST_JWKS;
  try {
    if (!env.ACCESS_ISSUER || !env.ACCESS_AUDIENCE || !env.CFLAG_PROJECT || !env.CFLAG_ENVIRONMENT) throw new Error("Missing configuration");
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!token) throw new Error("Missing assertion");
    const keys = localKeys ? createLocalJWKSet(localKeys) : accessKeys(env.ACCESS_ISSUER);
    const verified = await jwtVerify(token, keys, { issuer: env.ACCESS_ISSUER, audience: env.ACCESS_AUDIENCE, algorithms: ["RS256"], requiredClaims: ["sub", "exp"] });
    const { sub, common_name: clientId, type } = verified.payload;
    // Preserve existing user idempotency keys and reserve a separate namespace for services.
    if (sub && !sub.startsWith("service:")) actor = sub;
    else if (sub === "" && type === "app" && typeof clientId === "string" && clientId.trim()) actor = "service:" + clientId;
    else return reply({ error: "unauthorized" }, 401);
  } catch (error) {
    if (!localKeys && (error instanceof SigningKeysUnavailable || error instanceof errors.JWKSTimeout ||
      error instanceof errors.JWKSInvalid || (error instanceof errors.JOSEError && error.code === "ERR_JOSE_GENERIC"))) {
      return reply({ error: "access_keys_unavailable" }, 503);
    }
    return reply({ error: "unauthorized" }, 401);
  }

  if (!env.CFLAG_AUTHORITY_ENABLED && (!Array.isArray(env.CFLAG_ADMIN_ACTORS) || !env.CFLAG_ADMIN_ACTORS.includes(actor))) return reply({ error: "forbidden" }, 403);
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    const origin = request.headers.get("Origin");
    const cookies = request.headers.get("Cookie");
    if ((origin && origin !== new URL(request.url).origin) || (cookies && !origin && !actor.startsWith("service:"))) return reply({ error: "forbidden" }, 403);
  }

  const path = new URL(request.url).pathname;
  const catalog = env.CATALOG.getByName(scopedCatalogName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
  if (env.CFLAG_AUTHORITY_ENABLED && !await catalog.authorized(actor, "read")) return reply({ error: "forbidden" }, 403);
  if (env.CFLAG_AUTHORITY_ENABLED && request.method === "PUT" && path === "/v1/authority/grants") {
    const key = request.headers.get("Idempotency-Key");
    if (!key || key.length > 255) return reply({ error: "invalid_idempotency_key" }, 400);
    let body: unknown;
    try { body = await request.json(); } catch { return reply({ error: "invalid_request" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return reply({ error: "invalid_request" }, 400);
    const grant = body as Record<string, unknown>;
    if (Object.keys(grant).sort().join(",") !== "actor,roles" || typeof grant.actor !== "string" || !grant.actor || !Array.isArray(grant.roles) || grant.roles.some(role => !["admin", "operator", "approver"].includes(role)) || new Set(grant.roles).size !== grant.roles.length || (grant.actor.startsWith("service:") && grant.roles.includes("approver"))) return reply({ error: "invalid_request" }, 400);
    const status = await catalog.setGrant(actor, grant.actor, grant.roles as string[], key);
    return reply(status === 200 ? { ok: true } : { error: status === 403 ? "forbidden" : "conflict" }, status);
  }
  const approvalMatch = /^\/v1\/runs\/([^/]+)\/approvals$/.exec(path);
  if (env.CFLAG_AUTHORITY_ENABLED && request.method === "POST" && approvalMatch) {
    const key = request.headers.get("Idempotency-Key");
    if (!key || key.length > 255) return reply({ error: "invalid_idempotency_key" }, 400);
    let body: unknown;
    try { body = await request.json(); } catch { return reply({ error: "invalid_request" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join(",") !== "expectedRevision" || !Number.isSafeInteger((body as { expectedRevision: unknown }).expectedRevision)) return reply({ error: "invalid_request" }, 400);
    const run = await catalog.getDraft(approvalMatch[1]);
    if (!run) return reply({ error: "not_found" }, 404);
    const policyDigest = await digest(definition(run));
    const result = await catalog.approvePublish(actor, run.runId, (body as { expectedRevision: number }).expectedRevision, policyDigest, env.FLAGSHIP_APP_ID, key);
    return result.approvalId ? reply(result, 201) : reply({ error: result.status === 403 ? "forbidden" : "conflict" }, result.status);
  }
  if (request.method === "POST" && path === "/v1/runs") {
    const key = request.headers.get("Idempotency-Key");
    if (!key || key.length > 255) return reply({ error: "invalid_idempotency_key" }, 400);
    let body: unknown;
    try { body = await request.json(); } catch { return reply({ error: "invalid_request" }, 400); }
    const input = normalize(body);
    if (!input) return reply({ error: "invalid_request" }, 400);
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(input)));
    const digest = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const outcomesEndAtMs = input.endsAtMs + input.attributionMs;
    const run: DraftRun = { ...input, runId: crypto.randomUUID(), revision: 1, project: env.CFLAG_PROJECT, environment: env.CFLAG_ENVIRONMENT, outcomesEndAtMs, finalizeAtMs: outcomesEndAtMs + input.deliveryGraceMs, publicationState: "draft", desiredPolicy: null, confirmedPolicy: null };
    const result = await catalog.createDraft(actor, key, digest, run);
    return result.run ? reply(result.run, result.status) : reply({ error: result.status === 403 ? "forbidden" : "conflict" }, result.status);
  }
  const closeApprovalMatch = /^\/v1\/runs\/([^/]+)\/close-approvals$/.exec(path);
  const controlApprovalMatch = /^\/v1\/runs\/([^/]+)\/lifecycle-approvals$/.exec(path);
  const controlMatch = /^\/v1\/runs\/([^/]+)\/lifecycle$/.exec(path);
  if (env.CFLAG_AUTHORITY_ENABLED && request.method === "POST" && (controlApprovalMatch || controlMatch)) {
    const key = request.headers.get("Idempotency-Key");
    if (!key || key.length > 255) return reply({ error: "invalid_idempotency_key" }, 400);
    let body: unknown;
    try { body = await request.json(); } catch { return reply({ error: "invalid_request" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return reply({ error: "invalid_request" }, 400);
    const input = body as Record<string, unknown>;
    const expectedKeys = controlApprovalMatch ? "action,expectedLifecycleRevision" : "action,approvalId,expectedLifecycleRevision";
    if (Object.keys(input).sort().join(",") !== expectedKeys || !["pause", "resume", "stop", "rollback"].includes(String(input.action)) || !Number.isSafeInteger(input.expectedLifecycleRevision) || (controlMatch && (typeof input.approvalId !== "string" || !input.approvalId))) return reply({ error: "invalid_request" }, 400);
    const action = input.action as LifecycleAction;
    const revision = input.expectedLifecycleRevision as number;
    const result = controlApprovalMatch
      ? await catalog.approveControl(actor, controlApprovalMatch[1], action, revision, key)
      : await control(env, catalog, controlMatch![1], actor, action, revision, input.approvalId as string, key);
    if ("approvalId" in result && result.approvalId) return reply(result, 201);
    if ("run" in result && result.run && result.status === 200) return reply(result.run, 200);
    return reply({ error: result.status === 403 ? "forbidden" : result.status === 404 ? "not_found" : result.status === 503 ? "reconciliation_pending" : "conflict" }, result.status);
  }
  if (env.CFLAG_AUTHORITY_ENABLED && request.method === "POST" && closeApprovalMatch) {
    const key = request.headers.get("Idempotency-Key");
    if (!key || key.length > 255) return reply({ error: "invalid_idempotency_key" }, 400);
    let body: unknown;
    try { body = await request.json(); } catch { return reply({ error: "invalid_request" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join(",") !== "expectedLifecycleRevision" || !Number.isSafeInteger((body as { expectedLifecycleRevision: unknown }).expectedLifecycleRevision)) return reply({ error: "invalid_request" }, 400);
    const result = await catalog.approveClose(actor, closeApprovalMatch[1], (body as { expectedLifecycleRevision: number }).expectedLifecycleRevision, key);
    return result.approvalId ? reply(result, 201) : reply({ error: result.status === 403 ? "forbidden" : result.status === 404 ? "not_found" : "conflict" }, result.status);
  }
  const closeMatch = /^\/v1\/runs\/([^/]+)\/close-enrollment$/.exec(path);
  if (env.CFLAG_AUTHORITY_ENABLED && request.method === "POST" && closeMatch) {
    const key = request.headers.get("Idempotency-Key");
    if (!key || key.length > 255) return reply({ error: "invalid_idempotency_key" }, 400);
    let body: unknown;
    try { body = await request.json(); } catch { return reply({ error: "invalid_request" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return reply({ error: "invalid_request" }, 400);
    const input = body as Record<string, unknown>;
    if (Object.keys(input).sort().join(",") !== "approvalId,expectedLifecycleRevision" || typeof input.approvalId !== "string" || !input.approvalId || !Number.isSafeInteger(input.expectedLifecycleRevision)) return reply({ error: "invalid_request" }, 400);
    const result = await catalog.closeEnrollment(actor, closeMatch[1], input.expectedLifecycleRevision as number, input.approvalId, key);
    return result.run ? reply(result.run, 200) : reply({ error: result.status === 403 ? "forbidden" : result.status === 404 ? "not_found" : "conflict" }, result.status);
  }
  const auditMatch = /^\/v1\/runs\/([^/]+)\/publication-audit$/.exec(path);
  if (env.CFLAG_AUTHORITY_ENABLED && request.method === "GET" && auditMatch) {
    const result = await catalog.publicationAudit(actor, auditMatch[1]);
    return result.status === 200 ? reply(result, 200) : reply({ error: result.status === 403 ? "forbidden" : "not_found" }, result.status);
  }
  const verifyRetentionMatch = /^\/v1\/runs\/([^/]+)\/retention-verification$/.exec(path);
  if (!env.CFLAG_RETENTION_ENABLED && (verifyRetentionMatch || /^\/v1\/runs\/([^/]+)\/retention$/.test(path))) return reply({ error: "not_found" }, 404);
  if (request.method === "POST" && verifyRetentionMatch) {
    let body: unknown;
    try { body = await request.json(); } catch { return reply({ error: "invalid_request" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join(",") !== "snapshotId" || typeof (body as { snapshotId?: unknown }).snapshotId !== "string" || !(body as { snapshotId: string }).snapshotId) return reply({ error: "invalid_request" }, 400);
    const result = await catalog.verifyRetention(actor, verifyRetentionMatch[1], (body as { snapshotId: string }).snapshotId);
    return result.status === 200 ? reply(result, 200) : reply({ error: result.status === 403 ? "forbidden" : result.status === 404 ? "not_found" : "conflict" }, result.status);
  }
  const retentionMatch = /^\/v1\/runs\/([^/]+)\/retention$/.exec(path);
  if (request.method === "GET" && retentionMatch) {
    const result = await catalog.retentionStatus(actor, retentionMatch[1]);
    return result.status === 200 ? reply(result, 200) : reply({ error: result.status === 403 ? "forbidden" : "not_found" }, result.status);
  }
  if (request.method === "POST" && retentionMatch) {
    let body: unknown;
    try { body = await request.json(); } catch { return reply({ error: "invalid_request" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(",") !== "externalCleanupComplete,ingressQuiesced,noOutstandingObligations" || Object.values(body).some(value => value !== true)) return reply({ error: "invalid_request" }, 400);
    const runId = retentionMatch[1];
    const claim = await catalog.beginRetention(actor, runId, true);
    if (claim.status === 200) return reply({ status: "retired" }, 200);
    if (claim.status !== 202 || !claim.run) return reply({ error: claim.status === 403 ? "forbidden" : claim.status === 404 ? "not_found" : "retention_hold", ...(claim.reason ? { reason: claim.reason } : {}) }, claim.status);
    const run = claim.run;
    try {
      if (!await env.FIXTURE_OPERATIONS.getByName(scopeName(run.project, run.environment)).retire(runId)) return reply({ error: "retention_hold", reason: "unassigned_operations" }, 409);
      if (!await env.FACTS.getByName(scopedFactsName(run.project, run.environment, runId)).retire(factContract(run))) return reply({ error: "retention_hold", reason: "fact_contract_mismatch" }, 409);
      const finished = await catalog.finishRetention(actor, runId);
      return finished.status === 200 ? reply({ status: "retired" }, 200) : reply({ error: finished.status === 403 ? "forbidden" : "retention_hold" }, finished.status);
    } catch {
      return reply({ error: "retention_unavailable" }, 503);
    }
  }
  const reportMatch = /^\/v1\/runs\/([^/]+)\/report-jobs$/.exec(path);
  if (request.method === "POST" && reportMatch) {
    const key = request.headers.get("Idempotency-Key");
    if (!key || key.length > 255) return reply({ error: "invalid_idempotency_key" }, 400);
    const text = await request.text();
    try {
      const body: unknown = text.trim() ? JSON.parse(text) : {};
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) return reply({ error: "invalid_request" }, 400);
    } catch { return reply({ error: "invalid_request" }, 400); }
    const result = await catalog.submitReport(reportMatch[1], actor, key);
    if (!result.job) return reply({ error: result.status === 403 ? "forbidden" : result.status === 404 ? "not_found" : "conflict" }, result.status);
    if (!(env.CFLAG_TEST_FAULTS && request.headers.get("X-Cflag-Test-Fault") === "lost-kickoff")) {
      if (env.CFLAG_RECOVERY_TEST_GATE && env.CFLAG_TEST_FAULTS && env.CFLAG_ENVIRONMENT === "local") {
        if (!env.RECOVERY_GATE) throw new Error("Recovery admission unavailable");
        const gate = env.RECOVERY_GATE.getByName("recovery/" + scopeName(env.CFLAG_PROJECT, env.CFLAG_ENVIRONMENT));
        const reservation = await gate.begin("report", { type: "report-job", jobId: result.job.jobId });
        if (reservation && request.headers.get("X-Cflag-Test-Fault") !== "recovery-lost-report-dispatch") {
          ctx.waitUntil(env.REPORT_RUNNER.runReserved(result.job.jobId, reservation.id, reservation.generation).catch(() => emitDiagnostic({ event: "report_dispatch_failed", scope: { project: env.CFLAG_PROJECT, environment: env.CFLAG_ENVIRONMENT, runId: result.job!.runId, policyRevision: result.job!.revision }, jobId: result.job!.jobId, trigger: result.job!.trigger, phase: result.job!.phase })));
        }
      } else {
        ctx.waitUntil(env.REPORT_RUNNER.run(result.job.jobId).catch(() => emitDiagnostic({ event: "report_dispatch_failed", scope: { project: env.CFLAG_PROJECT, environment: env.CFLAG_ENVIRONMENT, runId: result.job!.runId, policyRevision: result.job!.revision }, jobId: result.job!.jobId, trigger: result.job!.trigger, phase: result.job!.phase })));
      }
    }
    return reply({ jobId: result.job.jobId, statusUrl: `/v1/report-jobs/${result.job.jobId}` }, 202);
  }
  const jobMatch = /^\/v1\/report-jobs\/([^/]+)$/.exec(path);
  if (request.method === "GET" && jobMatch) {
    const job = await catalog.reportJob(jobMatch[1]);
    return job ? reply({ jobId: job.jobId, runId: job.runId, state: job.state, attempts: job.attempts, error: job.error, ...(job.state === "complete" && job.snapshotId ? { snapshotId: job.snapshotId } : {}) }, 200) : reply({ error: "not_found" }, 404);
  }
  const latestMatch = /^\/v1\/runs\/([^/]+)\/reports\/latest$/.exec(path);
  if (request.method === "GET" && latestMatch) {
    const run = await catalog.getDraft(latestMatch[1]);
    if (!run) return reply({ error: "not_found" }, 404);
    const result = await catalog.latestReport(run.runId);
    if (result.migrating) return reply({ error: "report_migrating" }, 503);
    return result.snapshot ? reply(result.snapshot, 200) : reply({ error: "report_not_ready" }, 404);
  }
  const publishMatch = /^\/v1\/runs\/([^/]+)\/publish$/.exec(path);
  if (request.method === "POST" && publishMatch) {
    const key = request.headers.get("Idempotency-Key");
    if (!key || key.length > 255) return reply({ error: "invalid_idempotency_key" }, 400);
    let body: unknown;
    try { body = await request.json(); } catch { return reply({ error: "invalid_request" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["expectedRevision", "approvalId"].includes(key)) || !("expectedRevision" in body) || !Number.isSafeInteger(body.expectedRevision)) return reply({ error: "invalid_request" }, 400);
    const runId = publishMatch[1];
    const run = await catalog.getDraft(runId);
    if (!run) return reply({ error: "not_found" }, 404);
    const testTimeHeader = env.CFLAG_TEST_FAULTS ? request.headers.get("X-Cflag-Test-Confirmed-At") : null;
    const testTime = testTimeHeader === null ? undefined : Number(testTimeHeader);
    if (testTime !== undefined && !Number.isSafeInteger(testTime)) return reply({ error: "invalid_request" }, 400);
    const result = await publish(env, catalog, run, actor, key, body.expectedRevision as number, factContract, testTime, typeof (body as Record<string, unknown>).approvalId === "string" ? ((body as Record<string, unknown>).approvalId as string) : undefined);
    return "run" in result && result.run ? reply(result.run, result.status) : reply({ error: result.status === 403 ? "forbidden" : result.status === 409 ? "conflict" : "publish_unavailable" }, result.status);
  }
  const match = /^\/v1\/runs\/([^/]+)$/.exec(path);
  if (request.method === "GET" && match) {
    const run = await catalog.getDraft(match[1]);
    return run ? reply(run, 200) : reply({ error: "not_found" }, 404);
  }
  return reply({ error: "not_found" }, 404);
}
