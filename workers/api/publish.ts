import type { AdminEnv, DraftRun } from "./admin";
import type { ExperimentCatalog } from "./index";
import type { RunContract } from "./facts";
import { scopedFactsName } from "../names";

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

export function definition(run: DraftRun) {
  const variations = Object.fromEntries(["control", "treatment", "excluded"].map((arm) => [arm, {
    schemaVersion: 1, runId: run.runId, policyRevision: run.revision, arm,
    startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs,
  }]));
  return { key: run.flagKey, enabled: true, default_variation: "excluded", variations, rules: [
    { priority: 1, conditions: [], serve_variation: "control", rollout: { percentage: run.coveragePct / 2, attribute: "targetingKey" } },
    { priority: 2, conditions: [], serve_variation: "treatment", rollout: { percentage: run.coveragePct, attribute: "targetingKey" } },
  ] };
}

export async function digest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function observed(value: unknown) {
  if (!value || typeof value !== "object") throw new Error("Invalid flag response");
  const flag = value as Record<string, unknown>;
  if (typeof flag.key !== "string" || typeof flag.enabled !== "boolean" || typeof flag.default_variation !== "string" || !flag.variations || !Array.isArray(flag.rules)) throw new Error("Invalid flag response");
  return { key: flag.key, enabled: flag.enabled, default_variation: flag.default_variation, variations: flag.variations, rules: flag.rules.map((value: unknown) => {
    if (!value || typeof value !== "object") throw new Error("Invalid rule");
    const rule = value as Record<string, unknown>;
    return { priority: rule.priority, conditions: rule.conditions, serve_variation: rule.serve_variation, rollout: rule.rollout };
  }) };
}

export async function publish(env: AdminEnv, catalog: DurableObjectStub<ExperimentCatalog>, run: DraftRun, actor: string, key: string, revision: number, contract: (run: DraftRun) => RunContract, testConfirmedAtMs?: number, approvalId?: string) {
  const local = Boolean(env.CFLAG_TEST_FAULTS && env.FLAGSHIP_TEST_ORIGIN);
  if (!env.FLAGSHIP_APP_ID || (!local && (!env.FLAGSHIP_ACCOUNT_ID || !env.FLAGSHIP_API_TOKEN))) return { status: 503 };
  const desired = definition(run);
  const desiredDigest = await digest(desired);
  const requestDigest = await digest({ runId: run.runId, expectedRevision: revision });
  const claim = await catalog.claimPublish(run.runId, revision, actor, key, requestDigest, canonical(desired), desiredDigest, env.FLAGSHIP_APP_ID, approvalId);
  if (claim.status !== 202 || !claim.run || !claim.token) return claim;
  const token = claim.token;
  try {
    const facts = contract(claim.run);
    const initialized = await env.FACTS.getByName(scopedFactsName(facts.project, facts.environment, facts.runId)).initialize(facts);
    if (!initialized) return await catalog.finishPublish(run.runId, token, actor, key, "conflict");
    if (!await catalog.markLedgerInitialized(run.runId, token)) return { status: 503 };
    const base = local ? `${env.FLAGSHIP_TEST_ORIGIN}/cdn-cgi/local/explorer/api/flagship/apps/${encodeURIComponent(env.FLAGSHIP_APP_ID)}/flags` : `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.FLAGSHIP_ACCOUNT_ID)}/flagship/apps/${encodeURIComponent(env.FLAGSHIP_APP_ID)}/flags`;
    const headers = { "content-type": "application/json", ...(local ? {} : { authorization: `Bearer ${env.FLAGSHIP_API_TOKEN}` }) };
    async function read(): Promise<unknown | null> {
      const response = await fetch(`${base}/${encodeURIComponent(run.flagKey)}`, { headers });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("Flag read failed");
      const body = await response.json() as { success: boolean; result: unknown };
      if (!body.success) throw new Error("Flag read failed");
      return body.result;
    }
    let live = await read();
    if (!live) {
      try {
        const created = await fetch(base, { method: "POST", headers, body: JSON.stringify(desired) });
        if (!created.ok && created.status !== 409) throw new Error("Flag create failed");
      } catch { /* Reconcile a possibly committed create below. */ }
      live = await read();
      if (!live) throw new Error("Flag not visible");
    }
    const actual = await digest(observed(live));
    return await catalog.finishPublish(run.runId, token, actor, key, actual === desiredDigest ? "confirmed" : "conflict", testConfirmedAtMs);
  } catch {
    return await catalog.finishPublish(run.runId, token, actor, key, "retryable");
  }
}
