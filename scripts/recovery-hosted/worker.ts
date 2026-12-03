import { ExperimentCatalog } from "../../workers/api/index";
import { ExperimentFacts, hashFacts, type Fact, type RunContract } from "../../workers/api/facts";
import type { DraftRun } from "../../workers/api/admin";
import { RecoveryAdmission } from "../../workers/recovery/admission";
import { captureEventReference, withAdmission } from "../../packages/recovery-admission";
import { compareCaptureEvidence } from "../../packages/recovery-admission/reconcile";
import { storeManifest, manifestMatches } from "./evidence";

// These subclasses belong only to this isolated rehearsal Worker. They are not
// exported by the application Worker or bound to existing staging namespaces.
export class RecoveryCatalog extends ExperimentCatalog {
  async bookmark() { await this.ctx.storage.sync(); return this.ctx.storage.getCurrentBookmark(); }
  async scheduleRestore(bookmark: string) { return this.ctx.storage.onNextSessionRestoreBookmark(bookmark); }
  async restart() { this.ctx.abort("recovery rehearsal restart"); }
}
export class RecoveryFacts extends ExperimentFacts {
  async bookmark() { await this.ctx.storage.sync(); return this.ctx.storage.getCurrentBookmark(); }
  async scheduleRestore(bookmark: string) { return this.ctx.storage.onNextSessionRestoreBookmark(bookmark); }
  async restart() { this.ctx.abort("recovery rehearsal restart"); }
  async syntheticObservations() {
    const rows = this.ctx.storage.sql.exec<{ producer_id: string; event_id: string; digest: string; seq: number }>("SELECT producer_id, event_id, digest, seq FROM facts ORDER BY seq LIMIT 11").toArray();
    if (rows.length > 10 || rows.some(row => row.producer_id !== producer)) throw new Error("Unexpected synthetic facts");
    return Promise.all(rows.map(async row => ({ eventRef: await captureEventReference(row.producer_id, row.event_id), factDigest: row.digest, sequence: row.seq })));
  }
}
export class RecoveryBarrier extends RecoveryAdmission {
  async restart() { this.ctx.abort("recovery admission rehearsal restart"); }
}

type Env = { CATALOG: DurableObjectNamespace<RecoveryCatalog>; FACTS: DurableObjectNamespace<RecoveryFacts>; GATE: DurableObjectNamespace<RecoveryBarrier>; EVIDENCE: R2Bucket };
const runId = "rehearsal-run";
const actor = "rehearsal-operator";
const producer = "rehearsal-producer";
const names = ["main", "adjacent"] as const;
type FactName = typeof names[number];
const fixed = (value: unknown): value is FactName => names.some(name => name === value);
const catalog = (env: Env) => env.CATALOG.getByName("rehearsal-catalog");
const facts = (env: Env, name: FactName) => env.FACTS.getByName(`rehearsal-${name}`);

async function contract(env: Env): Promise<RunContract> {
  const run = await catalog(env).getDraft(runId);
  if (!run) throw new Error("rehearsal not seeded");
  return { runId, project: run.project, environment: run.environment, policyRevision: run.revision,
    startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs, conversionEvent: run.conversionEvent,
    attributionMs: run.attributionMs, deliveryGraceMs: run.deliveryGraceMs };
}
async function append(env: Env, name: FactName, eventId: string) {
  if (!/^(baseline|later|adjacent)$/.test(eventId)) throw new Error("invalid synthetic event");
  const run = await contract(env);
  const fact: Fact = { schemaVersion: 1, eventId, occurredAtMs: run.startsAtMs + 1,
    subjectKey: `synthetic-${eventId}`, policyRevision: run.policyRevision, kind: "exposure", arm: "control" };
  const hashed = await hashFacts([fact]);
  if (name === "adjacent") return facts(env, name).append(run, hashed, false, producer);
  const gate = env.GATE.getByName("rehearsal-barrier");
  const lease = await gate.begin("capture", { type: "capture", runId, producerId: producer,
    events: [{ eventRef: await captureEventReference(producer, eventId), factDigest: hashed[0].digest }] });
  if (!lease) throw new Error("Synthetic capture not admitted");
  const result = await facts(env, name).append(run, hashed, false, producer);
  if (!result.ok) { if (!await gate.finish(lease.id)) throw new Error("Synthetic lease release failed"); return result; }
  const receipt = result.receipts[0];
  if (result.receipts.length !== 1 || receipt.producerId !== producer || receipt.eventId !== eventId || !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1 || !await gate.completeCapture(lease.id, [receipt.sequence])) throw new Error("Synthetic evidence failed");
  return result;
}

async function route(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") return new Response("not found", { status: 404 });
    const path = new URL(request.url).pathname;
    const body = await request.json() as { name?: unknown; kind?: unknown; bookmark?: unknown; id?: unknown; generation?: unknown; after?: unknown; limit?: unknown; checkpointId?: unknown; caseId?: unknown; cursor?: unknown; testMissingEvidence?: unknown };
    const c = catalog(env);
    const gate = env.GATE.getByName("rehearsal-barrier");
    if (path === "/gate/status") return Response.json(await gate.status());
    if (path === "/gate/outstanding") {
      if ((body.after !== undefined && typeof body.after !== "string") || (body.limit !== undefined && typeof body.limit !== "number")) return new Response("invalid", { status: 400 });
      return Response.json(await gate.outstanding(body.after, body.limit));
    }
    if (path === "/gate/hold") return Response.json(await gate.hold());
    if (path === "/gate/open") return Response.json({ opened: typeof body.generation === "number" && await gate.open(body.generation) });
    if (path === "/gate/begin") return Response.json({ operation: await gate.begin("capture") });
    if (path === "/gate/begin-kind") {
      if (body.kind !== "control" && body.kind !== "capture" && body.kind !== "report") return new Response("invalid", { status: 400 });
      return Response.json({ operation: await gate.begin(body.kind) });
    }
    if (path === "/gate/finish") return Response.json({ finished: typeof body.id === "string" && await gate.finish(body.id) });
    if (path === "/gate/restart") { await gate.restart(); return new Response(null, { status: 204 }); }
    if (path === "/decision/checkpoint-start" && typeof body.generation === "number") return Response.json(await gate.testStartCheckpoint(body.generation, actor, ["catalog", "main"]));
    if (path === "/decision/begin" && typeof body.generation === "number" && typeof body.checkpointId === "string") return Response.json(await gate.testBeginRecovery(body.generation, body.checkpointId, actor));
    if (path === "/decision/status" && typeof body.caseId === "string") return Response.json(await gate.testRecoveryStatus(body.caseId));
    if (path === "/decision/accept" && typeof body.generation === "number" && typeof body.caseId === "string" && typeof body.cursor === "number") return Response.json(await gate.testAcceptLoss(body.caseId, body.generation, body.cursor, "rehearsal-reviewer"));
    if (path === "/decision/approve" && typeof body.generation === "number" && typeof body.caseId === "string") return Response.json(await gate.testApproveRecovery(body.caseId, body.generation, "rehearsal-reviewer"));
    if (path === "/decision/reconcile" && typeof body.generation === "number" && typeof body.caseId === "string") {
      const evidence = await gate.captureEvidence(0, 10);
      if (evidence.next !== null || evidence.records.some(record => record.context.runId !== runId || record.context.producerId !== producer)) throw new Error("Unexpected synthetic evidence");
      const observed = await facts(env, "main").syntheticObservations();
      const checks = [];
      for (const record of evidence.records) {
        const comparison = compareCaptureEvidence(record, { runId, producerId: producer }, observed, true);
        const verdict = comparison.matched ? "matched" : comparison.issues.every(issue => issue.reason === "missing") ? "missing" : "conflict";
        if (!await gate.testRecordEvidence(body.caseId, body.generation, record.cursor, verdict, actor)) throw new Error("Synthetic comparison was not recorded");
        checks.push({ cursor: record.cursor, verdict, issues: comparison.issues });
      }
      return Response.json({ checks });
    }
    if (["/checkpoint", "/restore", "/restart", "/reconcile-authority"].includes(path)) {
      const status = await gate.status();
      if (status.state !== "held" || status.active !== 0) return Response.json({ error: "not_quiescent" }, { status: 409 });
    }
    if (path === "/seed") {
      const now = Date.now();
      const run: DraftRun = { runId, project: "cflag", environment: "recovery-rehearsal", revision: 1,
        flagKey: "recovery-rehearsal", startsAtMs: now - 60_000, endsAtMs: now + 3_600_000,
        outcomesEndAtMs: now + 3_660_000, finalizeAtMs: now + 3_720_000, coveragePct: 100,
        conversionEvent: "synthetic-conversion", attributionMs: 60_000, deliveryGraceMs: 60_000,
        minMaturePerArm: 1, publicationState: "confirmed", ledgerInitialized: true,
        desiredPolicy: { digest: "synthetic-policy", appId: "synthetic-app" },
        confirmedPolicy: { digest: "synthetic-policy", appId: "synthetic-app" } };
      if (await c.getDraft(runId)) return Response.json({ error: "not_empty" }, { status: 409 });
      if (await c.setGrant("rehearsal-admin", actor, ["operator"], "grant") !== 200) throw new Error("grant failed");
      const created = await c.createDraft(actor, "create", "synthetic-request", run);
      if (created.status !== 201) throw new Error("draft failed");
      const runContract = await contract(env);
      if (!await facts(env, "main").initialize(runContract) || !await facts(env, "adjacent").initialize(runContract)) throw new Error("fact init failed");
      const baseline = await append(env, "main", "baseline");
      const adjacent = await append(env, "adjacent", "adjacent");
      if (!baseline.ok || !adjacent.ok) throw new Error("synthetic append failed");
      const submitted = await c.submitReport(runId, actor, "report");
      if (submitted.status !== 202 || !submitted.job) throw new Error("report submit failed");
      const job = await c.claimReport(submitted.job.jobId);
      if (!job?.leaseToken) throw new Error("report claim failed");
      const watermark = await facts(env, "main").watermark(false);
      const aggregate = await facts(env, "main").aggregate(job.asOfMs, watermark);
      if (!await c.updateReport(job.jobId, job.leaseToken, "watermark", watermark) ||
          !await c.updateReport(job.jobId, job.leaseToken, "complete", aggregate)) throw new Error("report completion failed");
      return Response.json({ run, baseline, adjacent, report: await c.latestReport(runId) });
    }
    if (path === "/checkpoint") {
      if (typeof body.generation !== "number" || typeof body.id !== "string") return new Response("invalid", { status: 400 });
      const manifest = [{ name: "catalog", bookmark: await c.bookmark() }, { name: "main", bookmark: await facts(env, "main").bookmark() }];
      const evidenceDigest = await storeManifest(env.EVIDENCE, manifest);
      if (!evidenceDigest || !await manifestMatches(env.EVIDENCE, manifest)) return Response.json({ error: "checkpoint_evidence_unavailable" }, { status: 409 });
      if (!await gate.testSealCheckpoint(body.generation, body.id, manifest, actor)) return Response.json({ error: "checkpoint_not_sealed" }, { status: 409 });
      return Response.json({ sealed: true, names: manifest.map(item => item.name), evidenceDigest });
    }
    if (path === "/later") return Response.json({ receipt: await append(env, "main", "later"), revoked: await c.setGrant("rehearsal-admin", actor, [], "revoke") });
    if (path === "/read") return Response.json({ run: await c.getDraft(runId), authorized: await c.authorized(actor, "operator"), main: await facts(env, "main").benchmarkStats(), adjacent: await facts(env, "adjacent").benchmarkStats(), report: await c.latestReport(runId) });
    if (path === "/replay") return Response.json({ receipt: await append(env, "main", "baseline") });
    if (path === "/restore") {
      if (body.bookmark !== undefined || typeof body.caseId !== "string" || typeof body.generation !== "number" || !["catalog", "main"].includes(String(body.name))) return new Response("invalid", { status: 400 });
      const manifest = await gate.testRecoveryManifest(body.caseId, body.generation);
      if (!manifest || manifest.length !== 2 || !manifest.some(item => item.name === "catalog") || !manifest.some(item => item.name === "main")) return Response.json({ error: "missing_manifest" }, { status: 409 });
      if (body.testMissingEvidence !== undefined && body.testMissingEvidence !== true) return new Response("invalid", { status: 400 });
      if (!await manifestMatches(env.EVIDENCE, manifest, body.testMissingEvidence === true)) return Response.json({ error: "checkpoint_evidence_unavailable" }, { status: 409 });
      const entry = manifest.find(item => item.name === body.name);
      if (!entry) return new Response("invalid", { status: 400 });
      const claim = await gate.testClaimRestore(body.caseId, body.generation, entry.name, actor);
      if (!claim || claim.bookmark !== entry.bookmark) return Response.json({ error: "restore_not_claimed" }, { status: 409 });
      const undo = entry.name === "catalog" ? await c.scheduleRestore(claim.bookmark) : await facts(env, "main").scheduleRestore(claim.bookmark);
      if (!await gate.testMarkRestoreScheduled(body.caseId, body.generation, entry.name, claim.token, undo, actor)) throw new Error("Synthetic restore schedule was not recorded");
      return Response.json({ undo });
    }
    if (path === "/decision/restore-undo") {
      if (typeof body.caseId !== "string" || typeof body.generation !== "number" || !["catalog", "main"].includes(String(body.name))) return new Response("invalid", { status: 400 });
      return Response.json({ undo: await gate.testRestoreUndo(body.caseId, body.generation, String(body.name)) });
    }
    if (path === "/restart") {
      if (typeof body.caseId !== "string" || typeof body.generation !== "number" || !["catalog", "main"].includes(String(body.name))) return new Response("invalid", { status: 400 });
      if (!await gate.testRestoreScheduled(body.caseId, body.generation, String(body.name))) return Response.json({ error: "restore_not_scheduled" }, { status: 409 });
      if (body.name === "catalog") await c.restart();
      else await facts(env, "main").restart();
      return Response.json({ restarted: true });
    }
    if (path === "/decision/verify-restore") {
      if (typeof body.caseId !== "string" || typeof body.generation !== "number" || !["catalog", "main"].includes(String(body.name))) return new Response("invalid", { status: 400 });
      if (!await gate.testRestoreScheduled(body.caseId, body.generation, String(body.name))) return Response.json({ error: "restore_not_scheduled" }, { status: 409 });
      if (body.name === "catalog") {
        const run = await c.getDraft(runId);
        const report = await c.latestReport(runId);
        if (!run || run.runId !== runId || run.revision !== 1 || run.confirmedPolicy?.digest !== "synthetic-policy" || !await c.authorized(actor, "operator") || report?.snapshot?.factWatermark !== 1) return Response.json({ error: "restore_not_verified" }, { status: 409 });
      } else {
        const stats = await facts(env, "main").benchmarkStats();
        if (stats.total !== 1 || stats.exposures !== 1 || stats.outcomes !== 0 || stats.watermark !== 1) return Response.json({ error: "restore_not_verified" }, { status: 409 });
      }
      return Response.json({ verified: await gate.testVerifyRestore(body.caseId, body.generation, String(body.name), actor) });
    }
    if (path === "/reconcile-authority") return Response.json({ status: await c.setGrant("rehearsal-admin", actor, [], "reconcile") });
    return new Response("not found", { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (!["/seed", "/later", "/replay"].includes(path)) return route(request, env);
    const gate = env.GATE.getByName("rehearsal-barrier");
    const result = await withAdmission(gate, path === "/seed" ? "control" : "capture", () => route(request, env), response => response.status < 500);
    return result.admitted ? result.value : Response.json({ error: "recovery_hold" }, { status: 503 });
  },
};
