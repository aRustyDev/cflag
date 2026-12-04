import { createHash } from "node:crypto";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const root = await mkdtemp(join(tmpdir(), "cflag-catalog-"));
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com";
const audience = "fixture-audience";
const sign = async (claims = {}) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-operator").setExpirationTime("1h").sign(privateKey);
const token = await sign();
const base = "http://127.0.0.1:18794";
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", FLAGSHIP_APP_ID: "0000000000000000000000000000cf34", FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18795", CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry"), CFLAG_SUBJECT_SECRET: "synthetic-secret", CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server;
let output = "";
let launch = 0;
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18794"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", (chunk) => output += chunk);
  server.stderr.on("data", (chunk) => output += chunk);
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await fetch(`${base}/__ready`)).status === 404) return; } catch {}
    await delay(500);
  }
  throw new Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise((resolve) => server.once("exit", resolve));
  process.kill(-server.pid, "SIGTERM");
  await done;
}
async function req(path, method = "GET", body, key = "draft-key", assertion = token) {
  const headers = { "Cf-Access-Jwt-Assertion": assertion, "Idempotency-Key": key, "content-type": "application/json" };
  return fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const appId = env.FLAGSHIP_APP_ID;
const explorer = `${base}/cdn-cgi/local/explorer/api`;
let loseCreate = false;
let failRead = false;
let holdCreate = false;
let heldResolve;
let createObserved;
let onCreateObserved;
let expectedRun;
let proxyCreates = 0;
const proxy = createServer(async (incoming, outgoing) => {
  try {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    if (incoming.method === "GET" && failRead) {
      failRead = false;
      outgoing.writeHead(503).end();
      return;
    }
    if (incoming.method === "POST" && expectedRun) {
      const intents = await query("cflag-api-ExperimentCatalog", "catalog/cflag/local", `SELECT run_id FROM publish_intents WHERE run_id = '${expectedRun.runId}'`);
      const audit = await query("cflag-api-ExperimentCatalog", "catalog/cflag/local", `SELECT state FROM publish_audit WHERE run_id = '${expectedRun.runId}'`);
      const objects = await (await fetch(`${explorer}/workers/durable_objects/namespaces/cflag-api-ExperimentFacts/objects`)).json();
      assert.equal(intents.length, 1);
      assert(audit.length > 0);
      const current = await (await req(`/v1/runs/${expectedRun.runId}`)).json();
      assert.equal(current.ledgerInitialized, true);
      assert.equal(current.publicationState, "publishing");
      assert(objects.result.length > 0);
      const ledger = await query("cflag-api-ExperimentFacts", `facts/cflag/local/${expectedRun.runId}`, "SELECT contract FROM run_contract");
      assert.equal(ledger.length, 1);
      expectedRun = undefined;
    }
    if (incoming.method === "POST") proxyCreates++;
    const response = await fetch(base + incoming.url, { method: incoming.method, headers: { "content-type": "application/json" }, body: incoming.method === "POST" ? Buffer.concat(chunks) : undefined });
    const body = await response.text();
    if (incoming.method === "POST" && loseCreate) {
      loseCreate = false;
      failRead = true;
      outgoing.writeHead(503).end();
      return;
    }
    if (incoming.method === "POST" && holdCreate) {
      holdCreate = false;
      onCreateObserved();
      await new Promise((resolve) => heldResolve = resolve);
    }
    outgoing.writeHead(response.status, { "content-type": "application/json" }).end(body);
  } catch (error) { outgoing.writeHead(500).end(String(error)); }
});
await new Promise((resolve) => proxy.listen(18795, "127.0.0.1", resolve));
async function draft(flagKey, startsAtMs = Date.now() + 600000) {
  const response = await req("/v1/runs", "POST", { flagKey, startsAtMs, endsAtMs: startsAtMs + 3600000, attributionMs: 60000, conversionEvent: "purchase" }, `draft-${flagKey}`);
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}
async function publish(run, key = `publish-${run.flagKey}`, revision = 1) {
  return req(`/v1/runs/${run.runId}/publish`, "POST", { expectedRevision: revision }, key);
}
async function query(namespace, object, sql) {
  const response = await fetch(`${explorer}/workers/durable_objects/namespaces/${namespace}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: object, queries: [{ sql }] }) });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result[0].rows;
}

async function action(path, body, fault, failTelemetry = false) {
  return fetch(`${base}/__managed/${path}`, { method: "POST", headers: { "content-type": "application/json", ...(fault ? { "X-Cflag-Test-Fault": fault } : {}), ...(failTelemetry ? { "X-Cflag-Test-Telemetry": "fail" } : {}) }, body: JSON.stringify(body) });
}
async function json(response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return status === 200 ? response.json() : null;
}
const catalogQuery = (sql) => query("cflag-api-ExperimentCatalog", "catalog/cflag/local", sql);
async function reportTest(action, id, extra = {}) {
  return json(await fetch(`${base}/__poc/report-test`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, id, ...extra }) }));
}
async function capture(runId, events) {
  return fetch(`${base}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId, events }) });
}
async function schedule(time) {
  let response;
  for (let attempt = 0; attempt < 20; attempt++) {
    response = await fetch(`${explorer}/local/scheduled?worker=cflag-report`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cron: "*/15 * * * *", scheduled_time: time }) });
    if (response.status !== 502) break;
    await delay(250);
  }
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).result.outcome, "ok");
}
async function reportJob(id) {
  const rows = await catalogQuery(`SELECT record FROM report_jobs WHERE id = '${id}'`);
  assert.equal(rows.length, 1);
  return JSON.parse(rows[0][0]);
}
async function waitComplete(id) {
  const deadline = performance.now() + 20000; // 10s runner budget plus dispatch and polling.
  while (performance.now() < deadline) {
    const job = await reportJob(id);
    if (job.state === "complete") return job;
    assert.notEqual(job.state, "failed", job.error);
    await delay(100);
  }
  throw new Error(`Report job ${id} did not complete`);
}
async function submitReport(runId, key, lostKickoff = false) {
  const response = await fetch(`${base}/v1/runs/${runId}/report-jobs`, { method: "POST", headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": key, ...(lostKickoff ? { "X-Cflag-Test-Fault": "lost-kickoff" } : {}) }, body: "{}" });
  assert.equal(response.status, 202, await response.clone().text());
  return response.json();
}
try {
  await start();
  const run = await draft("managed-sdk", Date.now() - 5000);
  assert.equal((await publish(run)).status, 200);
  await stop();
  env.CFLAG_MANAGED_RUN = JSON.stringify({ flagKey: run.flagKey, runId: run.runId, policyRevision: run.revision, startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs, coveragePct: run.coveragePct, conversionEvent: run.conversionEvent, project: run.project, environment: run.environment });
  await start();
  const identities = {};
  for (let i = 0; i < 200 && Object.keys(identities).length < 2; i++) {
    const userId = `sdk-user-${i}`;
    const result = await json(await action("evaluate", { userId }));
    if (result.enrollment) identities[result.experience] ??= userId;
  }
  assert(identities.control && identities.treatment);
  const facts = () => query("cflag-api-ExperimentFacts", `facts/cflag/local/${run.runId}`, "SELECT event_id, kind, occurred_at_ms, subject_key, conversion_event FROM facts ORDER BY seq");
  const operations = () => query("cflag-fixture-FixtureOperations", "cflag/local", "SELECT id, effect, record FROM operations ORDER BY id");
  for (const arm of ["control", "treatment"]) {
    const input = { operationId: `pre-${arm}`, userId: identities[arm] };
    await json(await action("experience", input, "before_commit"), 503);
    assert(!(await facts()).some(row => row[0] === JSON.stringify([input.operationId, run.runId, "exposure"])));
    assert.equal((await operations()).find(row => row[0] === input.operationId)[1], 0);
    const replay = await json(await action("experience", input));
    assert.equal(replay.record.decision.experience, arm);
    const lost = { operationId: `lost-${arm}`, userId: identities[arm] };
    await json(await action("experience", lost, "lost_reply"), 503);
    const pendingOperation = (await operations()).find(row => row[0] === lost.operationId);
    assert.equal(pendingOperation[1], 0);
    const originalRecord = JSON.parse(pendingOperation[2]);
    const rows = await facts();
    const event = JSON.stringify([lost.operationId, run.runId, "exposure"]);
    assert.equal(rows.filter(row => row[0] === event).length, 1);
    const retried = await json(await action("experience", lost));
    assert.equal(retried.receipt.duplicates, 1);
    assert.deepEqual(retried.record, originalRecord);
    assert.equal(retried.record.occurredAtMs, rows.find(row => row[0] === event)[2]);
    assert.equal((await operations()).find(row => row[0] === lost.operationId)[1], 1);
  }
  const conversion = { operationId: "purchase", experienceOperationId: "lost-treatment" };
  await json(await action("conversion", conversion, "lost_reply"), 503);
  assert.equal((await operations()).find(row => row[0] === "purchase")[1], 1);
  const before = await facts();
  const outcomeId = JSON.stringify(["purchase", run.runId, "outcome"]);
  assert.equal(before.filter(row => row[0] === outcomeId).length, 1);
  const committedOutcome = await query("cflag-api-ExperimentFacts", `facts/cflag/local/${run.runId}`, "SELECT seq, event_id FROM facts WHERE kind = 'outcome'");
  assert.equal(committedOutcome.length, 1);
  await stop();
  await start();
  const retried = await json(await action("conversion", conversion));
  assert.equal(retried.receipt.duplicates, 1);
  assert.equal(retried.receipt.receipts[0].sequence, committedOutcome[0][0]);
  assert.equal(retried.receipt.receipts[0].eventId, committedOutcome[0][1]);
  assert.equal(retried.record.occurredAtMs, before.find(row => row[0] === outcomeId)[2]);
  assert.equal(before.find(row => row[0] === outcomeId)[4], "purchase");
  assert.equal(before.find(row => row[0] === outcomeId)[3], before.find(row => row[0] === JSON.stringify(["lost-treatment", run.runId, "exposure"]))[3]);
  assert.equal((await action("experience", { operationId: "lost-treatment", userId: "other" })).status, 409);
  assert.deepEqual(await facts(), before);
  const at = Date.now();
  const syntheticSubject = "synthetic-out-of-order";
  const outcome = { schemaVersion: 1, eventId: "early-outcome", kind: "outcome", subjectKey: syntheticSubject, policyRevision: run.revision, occurredAtMs: at - 100, conversionEvent: "purchase" };
  const exposure = { schemaVersion: 1, eventId: "late-exposure", kind: "exposure", subjectKey: syntheticSubject, policyRevision: run.revision, occurredAtMs: at - 200, arm: "control" };
  const outReceipt = await json(await capture(run.runId, [outcome]));
  const exposureReceipt = await json(await capture(run.runId, [exposure]));
  assert(outReceipt.receipts[0].sequence < exposureReceipt.receipts[0].sequence);
  assert.equal((await capture(run.runId, [{ ...exposure, eventId: "wrong-revision", policyRevision: run.revision + 1 }])).status, 400);
  const watermark = exposureReceipt.receipts[0].sequence;
  const slot = Math.ceil((Date.now() + 120000) / 900000) * 900000;
  assert(slot < run.finalizeAtMs && slot > at + run.attributionMs);
  const cutoff = Math.min(slot, run.outcomesEndAtMs);
  const manual = await submitReport(run.runId, "workflow-report", true);
  const submitted = await reportJob(manual.jobId);
  assert.equal(submitted.asOfMs, Math.min(submitted.requestedAtMs, run.outcomesEndAtMs));
  await catalogQuery(`UPDATE report_jobs SET record = json_set(record, '$.asOfMs', ${cutoff}) WHERE id = '${manual.jobId}'`);
  const firstClaim = await reportTest("claim", manual.jobId);
  assert.equal(firstClaim.phase, "interim");
  assert.equal(await reportTest("watermark", manual.jobId, { token: firstClaim.leaseToken, value: watermark }), true);
  await catalogQuery(`UPDATE report_jobs SET record = json_set(record, '$.leaseUntilMs', 0) WHERE id = '${manual.jobId}'`);
  assert.equal(await reportTest("complete", manual.jobId, { token: firstClaim.leaseToken }), false);
  assert.equal((await catalogQuery("SELECT id FROM report_snapshots")).length, 0);
  assert.deepEqual(await submitReport(run.runId, "workflow-report"), manual);
  const manualDone = await waitComplete(manual.jobId);
  assert.equal(manualDone.attempts, 2);
  await schedule(slot);
  const cronRows = await catalogQuery(`SELECT record FROM report_jobs WHERE dedupe_key = 'slot/${run.runId}/${run.revision}/${slot}'`);
  assert.equal(cronRows.length, 1);
  const cronDone = JSON.parse(cronRows[0][0]);
  assert.equal(cronDone.state, "complete");
  assert.notEqual(cronDone.jobId, manualDone.jobId);
  assert.equal(cronDone.phase, manualDone.phase);
  assert.equal(cronDone.asOfMs, manualDone.asOfMs);
  assert.equal(cronDone.watermark, manualDone.watermark);
  assert.deepEqual(cronDone.aggregate, manualDone.aggregate);
  assert.equal(cronDone.snapshotId, manualDone.snapshotId);
  assert.deepEqual(manualDone.aggregate, { schemaVersion: 1, control: { assigned: 2, mature: 2, converted: 1 }, treatment: { assigned: 1, mature: 1, converted: 1 }, crossoverSubjects: 0 });
  const snapshot = await json(await req(`/v1/runs/${run.runId}/reports/latest`));
  assert.equal(snapshot.control.rate, 0.5);
  assert.equal(snapshot.treatment.rate, 1);
  assert.equal(snapshot.absoluteLiftPercentagePoints, 50);
  assert.equal(snapshot.runId, run.runId);
  assert.equal(snapshot.policyRevision, run.revision);
  assert.equal(snapshot.factWatermark, watermark);
  assert.equal(snapshot.engineVersion, "binary-inference-v1");
  assert.equal(snapshot.interval95PercentagePoints, null);
  assert(snapshot.checks.suppressionReasons.includes("interim"));
  assert(snapshot.checks.suppressionReasons.includes("insufficient_maturity"));
  assert.equal(snapshot.checks.srmPValue, 1);
  const contractRows = await query("cflag-api-ExperimentFacts", `facts/cflag/local/${run.runId}`, "SELECT contract FROM run_contract");
  const contract = JSON.parse(contractRows[0][0]);
  assert.equal(contract.project, run.project);
  assert.equal(contract.environment, run.environment);
  assert.equal(contract.policyRevision, run.revision);
  const preservedFacts = await facts();
  assert.equal(preservedFacts.length, before.length + 2);
  assert.deepEqual(await submitReport(run.runId, "workflow-report"), manual);
  await schedule(slot);
  assert.equal((await reportJob(manual.jobId)).attempts, 2);
  assert.equal((await reportJob(cronDone.jobId)).attempts, 1);
  assert.equal((await catalogQuery(`SELECT id FROM report_jobs WHERE dedupe_key = 'slot/${run.runId}/${run.revision}/${slot}'`)).length, 1);
  assert.deepEqual(await json(await req(`/v1/runs/${run.runId}/reports/latest`)), snapshot);
  assert.equal((await catalogQuery(`SELECT id FROM report_snapshots WHERE id = '${snapshot.snapshotId}'`)).length, 1);
  await stop(); await start();
  assert.deepEqual(await json(await req(`/v1/runs/${run.runId}/reports/latest`)), snapshot);
  assert.deepEqual(await facts(), preservedFacts);
  assert.deepEqual(await query("cflag-api-ExperimentFacts", `facts/cflag/local/${run.runId}`, "SELECT contract FROM run_contract"), contractRows);
  const baseline = await json(await action("experience", { operationId: "missing" }));
  assert.equal(baseline.record.decision.reason, "missing_identity");
  const lagJob = await submitReport(run.runId, "diagnostic-lag", true);
  await catalogQuery(`UPDATE report_jobs SET record = json_set(record, '$.requestedAtMs', ${Date.now() - 65000}) WHERE id = '${lagJob.jobId}'`);
  await schedule(Date.now());
  assert.equal((await waitComplete(lagJob.jobId)).state, "complete");
  const sinkFailureInput = { operationId: "diagnostic-sink-failure", userId: identities.control };
  const sinkFailureResult = await json(await action("experience", sinkFailureInput, undefined, true));
  assert.equal(sinkFailureResult.record.decision.experience, "control");
  assert.equal(sinkFailureResult.receipt.inserted, 1);
  const sinkFailureReplay = await json(await action("experience", sinkFailureInput, undefined, true));
  assert.equal(sinkFailureReplay.receipt.duplicates, 1);
  assert.deepEqual(sinkFailureReplay.receipt.receipts, sinkFailureResult.receipt.receipts);
  const rollover = { operationId: "rollover-pending", userId: identities.control };
  await json(await action("experience", rollover, "lost_reply"), 503);
  const currentRollover = { operationId: "rollover-current", userId: identities.treatment };
  await json(await action("experience", currentRollover, "lost_reply"), 503);
  const [,, pendingRecord] = (await operations()).find(row => row[0] === rollover.operationId);
  // Simulate a pending operation stored before request digests and metrics were pinned.
  const legacyDigest = createHash("sha256").update(JSON.stringify(["experience", run.runId, rollover.userId])).digest("hex");
  await query("cflag-fixture-FixtureOperations", "cflag/local",
    `UPDATE operations SET digest = '${legacyDigest}', record = json_remove(record, '$.conversionEvent') WHERE id = '${rollover.operationId}' `);
  await stop();
  const mismatch = JSON.parse(env.CFLAG_MANAGED_RUN);
  mismatch.policyRevision++;
  env.CFLAG_MANAGED_RUN = JSON.stringify(mismatch);
  await start();
  const stale = await json(await action("experience", { operationId: "stale", userId: identities.control }));
  assert.equal(stale.record.decision.reason, "policy_mismatch");
  assert.equal(stale.receipt, null);
  const partialResponse = await req("/v1/runs", "POST", { flagKey: "sdk-partial", startsAtMs: Date.now() - 5000, endsAtMs: Date.now() + 600000, coveragePct: 40, conversionEvent: "renewal" }, "partial");
  assert.equal(partialResponse.status, 201);
  const partial = await partialResponse.json();
  assert.equal((await publish(partial)).status, 200);
  await stop();
  env.CFLAG_MANAGED_RUN = JSON.stringify({ flagKey: partial.flagKey, runId: partial.runId, policyRevision: partial.revision, startsAtMs: partial.startsAtMs, endsAtMs: partial.endsAtMs, coveragePct: partial.coveragePct, conversionEvent: partial.conversionEvent, project: partial.project, environment: partial.environment });
  await start();
  const rolloverReplay = await json(await action("experience", rollover));
  assert.equal(rolloverReplay.receipt.duplicates, 1);
  assert.equal(rolloverReplay.record.eventId, JSON.parse(pendingRecord).eventId);
  assert.equal(rolloverReplay.record.decision.enrollment.runId, run.runId);
  assert.equal((await action("experience", { ...rollover, userId: "conflict" })).status, 409);
  const currentReplay = await json(await action("experience", currentRollover));
  assert.equal(currentReplay.receipt.duplicates, 1);
  assert.equal(currentReplay.record.decision.enrollment.runId, run.runId);
  assert.equal(currentReplay.record.conversionEvent, "purchase");
  for (const [operationId, experienceOperationId] of [["legacy-rollover-purchase", rollover.operationId], ["rollover-purchase", currentRollover.operationId]]) {
    const converted = await json(await action("conversion", { operationId, experienceOperationId }));
    assert.equal(converted.record.enrollment.runId, run.runId);
    assert.equal(converted.record.metric, "purchase");
    assert.equal(converted.receipt.inserted, 1);
    assert((await facts()).some(row => row[0] === JSON.stringify([operationId, run.runId, "outcome"]) && row[4] === "purchase"));
  }
  assert.deepEqual(await query("cflag-api-ExperimentFacts", "facts/cflag/local/" + partial.runId, "SELECT seq FROM facts"), []);
  const leaked = await fetch(base + "/__poc/aggregate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: run.runId, asOfMs: Date.now(), maxSequence: 100 }) });
  assert.equal(leaked.status, 404);
  let excluded;
  for (let i = 0; i < 200 && !excluded; i++) {
    const userId = `partial-${i}`;
    const decision = await json(await action("evaluate", { userId }));
    if (!decision.enrollment) excluded = userId;
  }
  assert(excluded);
  const ineligible = await json(await action("experience", { operationId: "excluded", userId: excluded }));
  assert.equal(ineligible.record.decision.reason, "ineligible");
  assert.equal(ineligible.receipt, null);
  const baselinePurchase = { operationId: "baseline-purchase", experienceOperationId: "excluded" };
  const baselineResult = await json(await action("conversion", baselinePurchase));
  assert.equal(baselineResult.record.captureStatus, "not_enrolled");
  assert.equal(baselineResult.receipt, null);
  assert.equal((await operations()).find(row => row[0] === baselinePurchase.operationId)[1], 1);
  assert.deepEqual(await json(await action("conversion", baselinePurchase)), baselineResult);
  assert.deepEqual(await query("cflag-api-ExperimentFacts", "facts/cflag/local/" + partial.runId, "SELECT seq FROM facts"), []);

  const now = Date.now();
  const shortResponse = await req("/v1/runs", "POST", { flagKey: "sdk-short", startsAtMs: now - 60000, endsAtMs: now - 30000, attributionMs: 1000, deliveryGraceMs: 600000, conversionEvent: "short-purchase" }, "short");
  assert.equal(shortResponse.status, 201);
  const short = await shortResponse.json();
  const setup = await fetch(base + "/__poc/setup-ledger", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: short.runId }) });
  assert.equal(setup.status, 200);
  const shortEnrollment = { runId: short.runId, policyRevision: short.revision, subjectKey: "short-subject", arm: "control" };
  const shortExposure = { kind: "experience", decision: { enrollment: shortEnrollment, experience: "control", reason: "enrolled" },
    conversionEvent: short.conversionEvent, eventId: JSON.stringify(["short-exposure", short.runId, "exposure"]), occurredAtMs: short.endsAtMs - 1 };
  assert.equal((await capture(short.runId, [{ schemaVersion: 1, subjectKey: shortEnrollment.subjectKey, policyRevision: short.revision, arm: "control", kind: "exposure",
    eventId: shortExposure.eventId, occurredAtMs: shortExposure.occurredAtMs }])).status, 200);
  await query("cflag-fixture-FixtureOperations", "cflag/local",
    `INSERT INTO operations(id, digest, record, effect) VALUES ('short-exposure', 'seeded', '${JSON.stringify(shortExposure)}', 1)`);
  const latePurchase = { operationId: "late-purchase", experienceOperationId: "short-exposure" };
  const late = await json(await action("conversion", latePurchase));
  assert.equal(late.record.captureStatus, "outside_outcome_window");
  assert(late.record.occurredAtMs >= short.outcomesEndAtMs);
  assert.equal(late.receipt, null);
  assert.deepEqual(await json(await action("conversion", latePurchase)), late);
  assert.equal((await operations()).find(row => row[0] === latePurchase.operationId)[1], 1);
  assert.deepEqual(await query("cflag-api-ExperimentFacts", "facts/cflag/local/" + short.runId, "SELECT kind FROM facts"), [["exposure"]]);

  const crossAt = Date.now();
  const crossover = [
    { schemaVersion: 1, eventId: "cross-first", kind: "exposure", subjectKey: "cross-subject", policyRevision: partial.revision, occurredAtMs: crossAt - 100, arm: "control" },
    { schemaVersion: 1, eventId: "cross-second", kind: "exposure", subjectKey: "cross-subject", policyRevision: partial.revision, occurredAtMs: crossAt, arm: "treatment" },
  ];
  assert.equal((await capture(partial.runId, crossover)).status, 200);
  const crossJob = await submitReport(partial.runId, "crossover-report");
  const crossDone = await waitComplete(crossJob.jobId);
  assert.equal(crossDone.aggregate.control.assigned, 1);
  assert.equal(crossDone.aggregate.treatment.assigned, 0);
  assert.equal(crossDone.aggregate.crossoverSubjects, 1);
  assert.deepEqual(await json(await req(`/v1/runs/${run.runId}/reports/latest`)), snapshot);
  const crossSnapshot = await json(await req("/v1/runs/" + partial.runId + "/reports/latest"));
  assert.equal(crossSnapshot.snapshotId, crossDone.snapshotId);
  assert.equal(crossSnapshot.checks.crossoverSubjects, 1);
  const retireTest = async (store, runId) => json(await fetch(`${base}/__poc/retire-test`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ store, runId, project: "cflag", environment: "local" }) }));
  const shortEvent = { schemaVersion: 1, subjectKey: shortEnrollment.subjectKey, policyRevision: short.revision, arm: "control", kind: "exposure", eventId: shortExposure.eventId, occurredAtMs: shortExposure.occurredAtMs };
  const adjacentBefore = await query("cflag-api-ExperimentFacts", `facts/cflag/local/${partial.runId}`, "SELECT * FROM facts ORDER BY seq");
  const operationIdsBefore = (await operations()).map(row => row[0]);
  await query("cflag-fixture-FixtureOperations", "cflag/local", `INSERT INTO operations(id,digest,record,effect) VALUES ('ambiguous-legacy', 'x', '{"kind":"conversion","eventId":null}', 1)`);
  assert.equal(await retireTest("operations", short.runId), false);
  assert((await operations()).some(row => row[0] === "short-exposure"));
  await query("cflag-fixture-FixtureOperations", "cflag/local", "DELETE FROM operations WHERE id = 'ambiguous-legacy'");
  assert.equal(await retireTest("operations", short.runId), true);
  assert.equal(await retireTest("operations", short.runId), true);
  const remaining = (await operations()).map(row => row[0]);
  assert.deepEqual(remaining, operationIdsBefore.filter(id => !["short-exposure", "late-purchase"].includes(id)));
  assert.equal(await retireTest("facts", short.runId), true);
  assert.equal(await retireTest("facts", short.runId), true);
  assert.deepEqual(await query("cflag-api-ExperimentFacts", `facts/cflag/local/${short.runId}`, "SELECT * FROM facts"), []);
  assert.equal((await capture(short.runId, [shortEvent])).status, 404);
  assert.deepEqual(await query("cflag-api-ExperimentFacts", `facts/cflag/local/${partial.runId}`, "SELECT * FROM facts ORDER BY seq"), adjacentBefore);
  assert.deepEqual(await json(await req("/v1/runs/" + partial.runId + "/reports/latest")), crossSnapshot);

  // An existing scoped operation remains replayable across run rollover, but its scope cannot be relabeled.
  const scopedRollover = await json(await action("experience", { ...rollover, runId: run.runId }));
  assert.equal(scopedRollover.receipt.duplicates, 1);
  assert.equal((await action("experience", { ...rollover, runId: partial.runId })).status, 409);
  assert.equal((await action("experience", { operationId: "invalid-scope", userId: excluded, runId: "" })).status, 400);

  // After any retirement, a missing operation ID without its original run scope is ambiguous.
  const unscopedNew = { operationId: "after-retirement-unscoped", userId: excluded };
  assert.equal((await action("experience", unscopedNew)).status, 409);
  assert(!(await operations()).some(row => row[0] === unscopedNew.operationId));
  const scopedNew = { operationId: "after-retirement-scoped", userId: excluded, runId: partial.runId };
  const scopedBaseline = await json(await action("experience", scopedNew));
  assert.equal(scopedBaseline.record.decision.reason, "ineligible");
  assert.equal(scopedBaseline.receipt, null);
  assert.deepEqual(await json(await action("experience", scopedNew)), scopedBaseline);
  assert.deepEqual(await json(await action("conversion", baselinePurchase)), baselineResult);

  // A delayed, formerly valid request cannot be rebound to the adjacent run after erasure.
  assert.equal(await retireTest("operations", run.runId), true);
  assert.equal(await retireTest("facts", run.runId), true);
  assert.equal((await action("experience", rollover)).status, 409);
  assert.equal((await action("experience", { ...rollover, runId: run.runId })).status, 409);
  assert(!(await operations()).some(row => row[0] === rollover.operationId));
  assert.deepEqual(await query("cflag-api-ExperimentFacts", `facts/cflag/local/${partial.runId}`, "SELECT * FROM facts ORDER BY seq"), adjacentBefore);
  await stop(); await start();
  assert.equal((await capture(short.runId, [shortEvent])).status, 404);
  assert.deepEqual(await query("cflag-api-ExperimentFacts", `facts/cflag/local/${partial.runId}`, "SELECT * FROM facts ORDER BY seq"), adjacentBefore);
  await stop();
  env.CFLAG_TEST_FAULTS = "0";
  await start();
  for (const [path, body] of [
    ["assignment", { coveragePct: 100 }],
    ["smoke", { marker: "unused" }],
    ["capture", { runId: partial.runId, events: crossover }],
    ["aggregate", { runId: partial.runId, asOfMs: Date.now(), maxSequence: 100 }],
    ["managed-aggregate", { runId: partial.runId, asOfMs: Date.now(), maxSequence: 100 }],
    ["retire-test", { runId: short.runId, store: "facts", project: "cflag", environment: "local" }],
  ]) {
    const blocked = await fetch(base + "/__poc/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(blocked.status, 404, path);
  }
  assert.equal((await action("conversion", latePurchase)).status, 409);
  const diagnosticNames = ["evaluation_diagnostic", "capture_completed", "capture_failure", "capture_held", "capture_lag", "fact_storage_sample", "outcome_skipped", "report_completed", "report_failed", "report_dispatch_failed", "report_lag", "report_scheduler_tick"];
  const diagnosticLines = output.split("\n").filter(line => diagnosticNames.some(name => line.includes(`"event":"${name}"`)));
  assert(diagnosticLines.some(line => line.includes('"category":"revision_mismatch"') && line.includes(`"runId":"${run.runId}"`) && line.includes('"policyRevision":2') && line.includes('"observedRevision":1')));
  assert(diagnosticLines.some(line => line.includes('"category":"missing_identity"')));
  assert(diagnosticLines.some(line => line.includes('"event":"report_completed"') && line.includes(`"runId":"${run.runId}"`) && line.includes('"policyRevision":1')));
  assert(diagnosticLines.some(line => line.includes('"event":"report_lag"') && line.includes(`"jobId":"${lagJob.jobId}"`) && line.includes('"policyRevision":1')));
  assert(diagnosticLines.some(line => line.includes('"event":"report_scheduler_tick"')));
  const samples = diagnosticLines.filter(line => line.includes('"event":"fact_storage_sample"')).map(line => JSON.parse(line.slice(line.indexOf("{"), line.lastIndexOf("}") + 1)));
  assert(samples.some(sample => sample.runId === run.runId && sample.policyRevision === run.revision && Number.isSafeInteger(sample.databaseBytes) && sample.databaseBytes > 0 && Number.isSafeInteger(sample.observedAtMs)));
  assert(samples.some(sample => sample.runId === partial.runId && Number.isSafeInteger(sample.databaseBytes) && sample.databaseBytes > 0));
  const allowedDiagnosticFields = new Set(["event", "alert", "project", "environment", "runId", "policyRevision", "correlationId", "jobId", "category", "observedRevision", "observedVariant", "status", "kind", "trigger", "phase", "durationMs", "queueLagMs", "attempt", "watermark", "databaseBytes", "observedAtMs"]);
  for (const line of diagnosticLines) {
    for (const forbidden of [env.CFLAG_SUBJECT_SECRET, ...Object.values(identities), "synthetic-out-of-order", '"subjectKey"', '"eventId"', '"conversionEvent"']) assert(!line.includes(forbidden), `Unsafe diagnostic output: ${forbidden}`);
    const payload = JSON.parse(line.slice(line.indexOf("{"), line.lastIndexOf("}") + 1));
    assert(Object.keys(payload).every(key => allowedDiagnosticFields.has(key)), `Unexpected diagnostic field: ${Object.keys(payload)}`);
  }

  console.log("PASS alternate Flagship app, run rollover, baseline and late purchases, fixture isolation, manual cutoff, and published reports");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await new Promise(resolve => proxy.close(resolve));
  await rm(root, { recursive: true, force: true });
}
