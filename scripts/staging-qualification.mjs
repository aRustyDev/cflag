import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const runId = process.env.CFLAG_STAGE_RUN_ID;
const clientId = process.env.CFLAG_STAGE_ACCESS_CLIENT_ID;
const clientSecret = process.env.CFLAG_STAGE_ACCESS_CLIENT_SECRET;
const api = process.env.CFLAG_STAGE_API_ORIGIN ?? "https://cflag-stage-api.sow.foo";
const app = process.env.CFLAG_STAGE_APP_ORIGIN ?? "https://cflag-stage-app.sow.foo";
if (!runId || !clientId || !clientSecret) throw new Error("Missing staging qualification configuration");
const headers = { "CF-Access-Client-Id": clientId, "CF-Access-Client-Secret": clientSecret, "User-Agent": "Mozilla/5.0 (compatible; cflag-staging-qualification/1.0)", "content-type": "application/json" };
async function request(origin, path, { method = "GET", body, key, authenticated = true } = {}) {
  const h = { ...headers, ...(key ? { "Idempotency-Key": key } : {}) };
  if (!authenticated) { delete h["CF-Access-Client-Id"]; delete h["CF-Access-Client-Secret"]; }
  const response = await fetch(origin + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(30000) });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: response.status, data };
}
const tag = randomUUID();
const now = Date.now();
const draftInput = { flagKey: `qualify-${tag}`, startsAtMs: now + 3600000, endsAtMs: now + 7200000, conversionEvent: "synthetic" };
const draftKey = `qualify-draft-${tag}`;
const draft = await request(api, "/v1/runs", { method: "POST", body: draftInput, key: draftKey });
assert.equal(draft.status, 201);
assert.deepEqual((await request(api, "/v1/runs", { method: "POST", body: draftInput, key: draftKey })).data, draft.data);
assert.equal((await request(api, "/v1/runs", { method: "POST", body: { ...draftInput, conversionEvent: "other" }, key: draftKey })).status, 409);
assert.equal((await request(api, `/v1/runs/${draft.data.runId}/report-jobs`, { method: "POST", body: {}, key: `draft-report-${tag}` })).status, 409);
const missing = await request(api, `/v1/runs/${draft.data.runId}/reports/latest`);
assert.equal(missing.status, 404);
assert.equal(missing.data.error, "report_not_ready");
const read = await request(api, `/v1/runs/${runId}`);
assert.equal(read.status, 200);
assert.equal(read.data.publicationState, "confirmed");
assert.equal(read.data.environment, "staging");
assert(Date.now() >= read.data.startsAtMs && Date.now() < read.data.endsAtMs, "Run is outside enrollment");
const denied = await request(api, `/v1/runs/${runId}`, { authenticated: false });
assert([401, 403].includes(denied.status));
assert.equal((await request(api, `/v1/runs/${runId}/publish`, { method: "POST", body: { expectedRevision: read.data.revision + 1 }, key: `stale-${tag}` })).status, 409);
const arms = {};
for (let i = 0; i < 100 && Object.keys(arms).length < 2; i++) {
  const operationId = `qualify-${tag}-${i}`;
  const input = { operationId, userId: `synthetic-${tag}-${i}` };
  const action = await request(app, "/__managed/experience", { method: "POST", body: input });
  assert.equal(action.status, 200);
  const arm = action.data.record.decision.experience;
  if ((arm === "control" || arm === "treatment") && !arms[arm]) {
    const enrollment = action.data.record.decision.enrollment;
    assert.equal(enrollment.runId, runId);
    assert.equal(enrollment.policyRevision, read.data.revision);
    const replay = await request(app, "/__managed/experience", { method: "POST", body: input });
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.data.receipt.receipts, action.data.receipt.receipts);
    const conversion = await request(app, "/__managed/conversion", { method: "POST", body: { operationId: `convert-${tag}-${i}`, experienceOperationId: operationId } });
    assert.equal(conversion.status, 200);
    assert.equal(conversion.data.receipt.ok, true);
    arms[arm] = { exposureSequence: action.data.receipt.receipts[0].sequence, outcomeSequence: conversion.data.receipt.receipts[0].sequence };
  }
}
assert.deepEqual(Object.keys(arms).sort(), ["control", "treatment"]);
const reportKey = `qualify-report-${tag}`;
const submitted = await request(api, `/v1/runs/${runId}/report-jobs`, { method: "POST", body: {}, key: reportKey });
assert.equal(submitted.status, 202);
const replay = await request(api, `/v1/runs/${runId}/report-jobs`, { method: "POST", body: {}, key: reportKey });
assert.equal(replay.data.jobId, submitted.data.jobId);
let status;
for (let i = 0; i < 60; i++) {
  status = await request(api, submitted.data.statusUrl);
  assert.equal(status.status, 200);
  if (["complete", "failed"].includes(status.data.state)) break;
  await delay(1000);
}
assert.equal(status.data.state, "complete");
const latest = await request(api, `/v1/runs/${runId}/reports/latest`);
assert.equal(latest.status, 200);
assert.equal(latest.data.runId, runId);
assert.equal(latest.data.policyRevision, read.data.revision);
assert(latest.data.factWatermark >= Math.max(...Object.values(arms).map(arm => arm.outcomeSequence)));
assert(latest.data.control.assigned > 0 && latest.data.treatment.assigned > 0);
assert.equal(latest.data.engineVersion, "binary-inference-v1");
console.log(JSON.stringify({ verifiedAt: new Date().toISOString(), runId, revision: read.data.revision, observedPolicy: read.data.confirmedPolicy.digest, arms, job: status.data, snapshot: { id: latest.data.snapshotId, phase: latest.data.phase, asOfMs: latest.data.asOfMs, watermark: latest.data.factWatermark, controlAssigned: latest.data.control.assigned, treatmentAssigned: latest.data.treatment.assigned, checks: latest.data.checks } }, null, 2));
