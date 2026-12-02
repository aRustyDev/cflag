import type { AdminEnv } from "./admin";
import { factContract, type ExperimentCatalog } from "./index";
import type { LifecycleAction, LifecycleGateReceipt } from "./facts";
import { definition, digest, observed } from "./publish";
import { scopedFactsName } from "../names";

export async function control(env: AdminEnv, catalog: DurableObjectStub<ExperimentCatalog>, runId: string, actor: string, action: LifecycleAction, revision: number, approvalId: string, key: string) {
  const local = Boolean(env.CFLAG_TEST_FAULTS && env.FLAGSHIP_TEST_ORIGIN);
  if (!env.FLAGSHIP_APP_ID || (!local && (!env.FLAGSHIP_ACCOUNT_ID || !env.FLAGSHIP_API_TOKEN))) return { status: 503 };
  const claim = await catalog.claimControl(actor, runId, action, revision, approvalId, key);
  if (claim.status !== 202 || !claim.run || !claim.token || !claim.operationId) return claim;
  const { run, token, operationId } = claim;
  try {
    if (run.confirmedPolicy?.appId !== env.FLAGSHIP_APP_ID) throw new Error("Flagship scope changed");
    const desired = definition(run);
    const originalDigest = await digest(desired);
    if (originalDigest !== run.confirmedPolicy.digest) throw new Error("Run policy changed");
    const disabledDigest = await digest({ ...desired, enabled: false });
    let wantEnabled = action === "resume";
    const facts = factContract(run);
    const ledger = env.FACTS.getByName(scopedFactsName(facts.project, facts.environment, facts.runId));
    let receipt: LifecycleGateReceipt | null = null;
    let expiredResume = false;
    if (wantEnabled && Date.now() >= run.endsAtMs) {
      const state = await ledger.inspectLifecycle(facts, operationId);
      if (!state) throw new Error("Lifecycle gate unavailable");
      if (state.receipt) receipt = state.receipt;
      else if (state.gate.state === "paused" && state.gate.revision === revision) {
        // No resume can cross its deadline now; first restore the disabled policy.
        wantEnabled = false;
        expiredResume = true;
      } else throw new Error("Lifecycle gate conflict");
    }
    const desiredDigest = wantEnabled ? originalDigest : disabledDigest;
    // Close the fact-owner gate before changing a remote policy that can be stale at the edge.
    if (action !== "resume") {
      receipt = await ledger.applyLifecycle(facts, action, revision + 1, operationId);
      if (!receipt) throw new Error("Lifecycle gate conflict");
    }
    const base = local ? `${env.FLAGSHIP_TEST_ORIGIN}/cdn-cgi/local/explorer/api/flagship/apps/${encodeURIComponent(env.FLAGSHIP_APP_ID)}/flags` : `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.FLAGSHIP_ACCOUNT_ID)}/flagship/apps/${encodeURIComponent(env.FLAGSHIP_APP_ID)}/flags`;
    const url = `${base}/${encodeURIComponent(run.flagKey)}`;
    const headers = { "content-type": "application/json", ...(local ? {} : { authorization: `Bearer ${env.FLAGSHIP_API_TOKEN}` }) };
    async function read() {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error("Flag read failed");
      const body = await response.json() as { success: boolean; result: unknown };
      if (!body.success || !body.result || typeof body.result !== "object") throw new Error("Invalid flag response");
      return body.result as Record<string, unknown>;
    }
    let live = await read();
    let actual = await digest(observed(live));
    if (actual !== originalDigest && actual !== disabledDigest) throw new Error("Flag policy conflict");
    if (actual !== desiredDigest) {
      // PUT replaces all editable fields, including optional operator metadata.
      const update = { ...observed(live), enabled: wantEnabled,
        ...(Object.hasOwn(live, "description") ? { description: live.description } : {}),
        ...(Object.hasOwn(live, "metadata") ? { metadata: live.metadata } : {}) };
      const response = await fetch(url, { method: "PUT", headers, body: JSON.stringify(update), signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error("Flag update failed");
      live = await read();
      actual = await digest(observed(live));
    }
    if (actual !== desiredDigest) throw new Error("Flag observation pending");
    if (expiredResume) {
      if (!await catalog.cancelExpiredResume(runId, token)) throw new Error("Resume cancellation conflict");
      return { status: 409 };
    }
    // Resume only after the same scoped policy is observed and while the original window remains open.
    if (wantEnabled && !receipt) {
      receipt = await ledger.applyLifecycle(facts, action, revision + 1, operationId);
      if (!receipt) throw new Error("Lifecycle gate conflict");
    }
    return await catalog.finishControl(runId, token, receipt!, actual);
  } catch {
    await catalog.releaseControl(runId, token);
    return { status: 503 };
  }
}
