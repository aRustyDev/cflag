import { createLocalJWKSet, createRemoteJWKSet, customFetch, errors, jwtVerify, type JSONWebKeySet } from "jose";
import type { RecoveryDecisionAudit, RecoveryDecisionRequest } from "./decision-audit";
import type { RecoveryAdmission } from "./admission";

/** No configuration currently exposes or binds this experimental surface. */
type DecisionEnv = {
  CFLAG_RECOVERY_DECISION_ENABLED?: boolean;
  CFLAG_RECOVERY_ACCESS_ISSUER?: string;
  CFLAG_RECOVERY_ACCESS_AUDIENCE?: string;
  CFLAG_RECOVERY_CONTROL_ORIGIN?: string;
  CFLAG_RECOVERY_DECISION_ACTORS?: string[];
  CFLAG_PROJECT?: string;
  CFLAG_ENVIRONMENT?: string;
  CFLAG_TEST_FAULTS?: boolean;
  CFLAG_RECOVERY_DECISION_TEST_KEYS?: JSONWebKeySet;
  RECOVERY_DECISION_AUDIT?: DurableObjectNamespace<RecoveryDecisionAudit>;
  CFLAG_RECOVERY_AUTH_HOLD_ENABLED?: boolean;
  RECOVERY_AUTH_HOLD?: DurableObjectNamespace<RecoveryAdmission>;
};
class KeysUnavailable extends Error {}
const resolvers = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
function remoteKeys(issuer: string) {
  let keys = resolvers.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), { [customFetch]: async (url, options) => {
      try { const response = await fetch(url, options); if (!response.ok) throw new Error("Keys unavailable"); return response; }
      catch (cause) { throw new KeysUnavailable("Keys unavailable", { cause }); }
    } });
    resolvers.set(issuer, keys);
  }
  return keys;
}
const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const safeName = /^[A-Za-z0-9_.:-]{1,128}$/;
const response = (status: number, error: string) => Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

async function limitedBody(request: Request): Promise<unknown> {
  if (!request.body) throw new Error("Missing body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 4096) { await reader.cancel(); throw new Error("Body too large"); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

/** Record authenticated requests; the separately enabled start_hold path may place a hold, but cannot reopen traffic. */
export async function handleRecoveryDecisionRequest(request: Request, env: DecisionEnv): Promise<Response> {
  if (env.CFLAG_RECOVERY_DECISION_ENABLED !== true) return response(503, "recovery_control_unavailable");
  const issuer = env.CFLAG_RECOVERY_ACCESS_ISSUER, audience = env.CFLAG_RECOVERY_ACCESS_AUDIENCE;
  const origin = env.CFLAG_RECOVERY_CONTROL_ORIGIN, project = env.CFLAG_PROJECT, environment = env.CFLAG_ENVIRONMENT;
  if (typeof issuer !== "string" || typeof audience !== "string" || !audience.trim() || audience !== audience.trim() || audience.length > 256 ||
      typeof origin !== "string" || typeof project !== "string" || typeof environment !== "string" || !safeName.test(project) || !safeName.test(environment) ||
      !Array.isArray(env.CFLAG_RECOVERY_DECISION_ACTORS) || !env.CFLAG_RECOVERY_DECISION_ACTORS.length ||
      env.CFLAG_RECOVERY_DECISION_ACTORS.some(actor => typeof actor !== "string" || !safeName.test(actor) || actor.startsWith("service:")) || !env.RECOVERY_DECISION_AUDIT) return response(503, "recovery_control_unavailable");
  try {
    const team = new URL(issuer), base = new URL(origin);
    if (team.protocol !== "https:" || !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team.hostname) || team.origin !== issuer ||
        base.protocol !== "https:" || base.origin !== origin || new URL(request.url).origin !== origin) return response(503, "recovery_control_unavailable");
  } catch { return response(503, "recovery_control_unavailable"); }
  if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/recovery/decision-requests") return response(404, "not_found");
  if (request.headers.get("Origin") !== origin || request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return response(403, "forbidden");
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return response(401, "unauthorized");
  let actor: string;
  try {
    const testKeys = environment === "local" && env.CFLAG_TEST_FAULTS === true && env.CFLAG_RECOVERY_DECISION_TEST_KEYS;
    const { payload } = await jwtVerify(token, testKeys ? createLocalJWKSet(testKeys) : remoteKeys(issuer), { issuer, audience, algorithms: ["RS256"], requiredClaims: ["sub", "exp"] });
    if (typeof payload.sub !== "string" || !safeName.test(payload.sub) || payload.sub.startsWith("service:") || payload.type !== "app") return response(401, "unauthorized");
    actor = payload.sub;
  } catch (error) {
    if (error instanceof KeysUnavailable || error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) return response(503, "access_keys_unavailable");
    return response(401, "unauthorized");
  }
  if (!env.CFLAG_RECOVERY_DECISION_ACTORS.includes(actor)) return response(403, "forbidden");
  const requestKey = request.headers.get("Idempotency-Key");
  if (!requestKey || !id.test(requestKey)) return response(400, "invalid_request");
  const requestId = requestKey.toLowerCase();
  let body: unknown;
  try { body = await limitedBody(request); } catch { return response(400, "invalid_request"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return response(400, "invalid_request");
  const value = body as Record<string, unknown>;
  if (Object.keys(value).sort().join(",") !== "action,evidenceDigest,generation" || !["request_hold", "request_reopen", "start_hold"].includes(value.action as string) ||
      !Number.isSafeInteger(value.generation) || (value.generation as number) < 0 || typeof value.evidenceDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.evidenceDigest)) return response(400, "invalid_request");
  if (value.action === "start_hold" && (env.CFLAG_RECOVERY_AUTH_HOLD_ENABLED !== true || !env.RECOVERY_AUTH_HOLD)) return response(503, "hold_unavailable");
  const scope = `${project}/${environment}`;
  const input: RecoveryDecisionRequest = { requestId, actor, scope, generation: value.generation as number, action: value.action as RecoveryDecisionRequest["action"], evidenceDigest: value.evidenceDigest };
  try {
    const audit = env.RECOVERY_DECISION_AUDIT.getByName(`recovery-decisions/${scope}`);
    const result = await audit.record(input);
    if (result === "conflict") return response(409, "idempotency_conflict");
    if (result !== "recorded" && result !== "duplicate") return response(503, "audit_unavailable");
    // The explicit hold control is a separate, unconfigured trusted binding.
    // Legacy hold and reopen requests remain record-only; a distinct action
    // cannot replay a previously recorded request into an effect. The journal
    // must acknowledge the intent before changing admission state.
    if (input.action === "start_hold") {
      if (env.CFLAG_RECOVERY_AUTH_HOLD_ENABLED !== true || !env.RECOVERY_AUTH_HOLD) return response(503, "hold_unavailable");
      // Claim and persist dispatch before any coordinator RPC. Once dispatched,
      // a lost response remains uncertain; retries do not automatically invoke
      // the coordinator again. An operator must reconcile this case separately.
      const dispatch = await audit.claimHoldDispatch(input.requestId);
      if (dispatch.status === "pending") return response(503, "hold_outcome_uncertain");
      let hold;
      if (dispatch.status === "completed") hold = dispatch.outcome;
      else {
        hold = await env.RECOVERY_AUTH_HOLD.getByName(`recovery/${scope}`).requestAuthenticatedHold(input);
        if (!await audit.completeHoldDispatch(input.requestId, hold)) return response(503, "hold_outcome_uncertain");
      }
      if (hold.result === "stale") return response(409, "stale_generation");
      if (hold.result === "conflict") return response(409, "idempotency_conflict");
      if (!("observed" in hold)) return response(503, "hold_unavailable");
      return Response.json({ status: dispatch.status === "completed" ? "duplicate" : hold.result, effect: "historical_hold_transition_recorded", currentStateVerified: false, observedAtRequest: hold.observed }, { status: dispatch.status === "completed" || hold.result === "duplicate" ? 200 : 202, headers: { "Cache-Control": "no-store" } });
    }
    return Response.json({ status: result, effect: "request_recorded_only" }, { status: result === "recorded" ? 202 : 200, headers: { "Cache-Control": "no-store" } });
  } catch { return response(503, "recovery_action_unavailable"); }
}
