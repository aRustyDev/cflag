import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

// Disposable local upgrade/downgrade rehearsal. It does not exercise hosted deployments.
const oldProject = process.env.CFLAG_ROLLBACK_BASE_CHECKOUT;
const candidateProject = process.env.CFLAG_ROLLBACK_CANDIDATE_CHECKOUT;
const expectRetentionSchema = process.env.CFLAG_ROLLBACK_EXPECT_RETENTION_SCHEMA !== "0";
if (!oldProject || !candidateProject || realpathSync(oldProject) === realpathSync(candidateProject)) throw new Error("Set CFLAG_ROLLBACK_BASE_CHECKOUT and CFLAG_ROLLBACK_CANDIDATE_CHECKOUT to separate local checkouts");
function cleanRevision(project) {
  execFileSync("git", ["-C", project, "diff", "--quiet"]);
  execFileSync("git", ["-C", project, "diff", "--cached", "--quiet"]);
  return execFileSync("git", ["-C", project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}
const oldRevision = cleanRevision(oldProject), candidateRevision = cleanRevision(candidateProject);
if (oldRevision === candidateRevision) throw new Error("Baseline and candidate revisions must differ");
const root = await mkdtemp(join(tmpdir(), "cflag-code-rollback-"));
const state = join(root, "primary");
const base = "http://127.0.0.1:18828", appId = "0000000000000000000000000000cf34";
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com", audience = "fixture-audience";
const token = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-operator").setExpirationTime("1h").sign(privateKey);
const inheritedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CFLAG_|FLAGSHIP_|ACCESS_|CLOUDFLARE_)/.test(key)));
const env = { ...inheritedEnv, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", FLAGSHIP_APP_ID: appId, FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18829", CFLAG_STATE_DIR: state, CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
env.CFLAG_RETENTION_ENABLED = "0";
env.CFLAG_AUTHORITY_ENABLED = "0";
env.CFLAG_SUBJECT_SECRET = "synthetic-rollback-secret";
let server, output = "", launch = 0;
const proxy = createServer(async (incoming, outgoing) => {
  try {
    const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
    const response = await fetch(base + incoming.url, { method: incoming.method, headers: { "content-type": "application/json" }, body: incoming.method === "GET" ? undefined : Buffer.concat(chunks) });
    outgoing.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
  } catch { outgoing.writeHead(503).end(); }
});
await new Promise(resolve => proxy.listen(18829, "127.0.0.1", resolve));
async function start(project) {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18828"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", chunk => output += chunk); server.stderr.on("data", chunk => output += chunk);
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw Error(`Server exited: ${output}`);
    try { if ((await fetch(`${base}/__ready`)).status === 404) return; } catch {}
    await delay(500);
  }
  throw Error(`Server did not start: ${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise(resolve => server.once("exit", resolve));
  process.kill(-server.pid, "SIGTERM"); await done;
}
async function request(path, method = "GET", body, key = "read") {
  return fetch(base + path, { method, headers: { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": key, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function checked(response, status = 200) {
  assert.equal(response.status, status, await response.clone().text()); return response.json();
}
const explorer = `${base}/cdn-cgi/local/explorer/api`;
async function query(namespace, object, sql) {
  const response = await fetch(`${explorer}/workers/durable_objects/namespaces/${namespace}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: object, queries: [{ sql }] }) });
  return (await checked(response)).result[0].rows;
}
const catalog = sql => query("cflag-api-ExperimentCatalog", "catalog/cflag/local", sql);
const facts = (id, sql) => query("cflag-api-ExperimentFacts", `facts/cflag/local/${id}`, sql);
async function draft(flagKey, endsAtMs) {
  const run = await checked(await request("/v1/runs", "POST", { flagKey, startsAtMs: Date.now() - 60000, endsAtMs, attributionMs: 600000, deliveryGraceMs: 60000, conversionEvent: "purchase" }, `draft-${flagKey}`), 201);
  const confirmed = await checked(await request(`/v1/runs/${run.runId}/publish`, "POST", { expectedRevision: run.revision }, `publish-${flagKey}`));
  assert.equal(confirmed.publicationState, "confirmed"); return confirmed;
}
async function submit(run, key) {
  const response = await fetch(`${base}/v1/runs/${run.runId}/report-jobs`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": key, "content-type": "application/json" }, body: "{}" });
  return checked(response, 202);
}
async function completed(job) {
  for (let i = 0; i < 200; i++) {
    const result = await checked(await request(job.statusUrl));
    if (result.state === "complete") return result;
    assert.notEqual(result.state, "failed"); await delay(100);
  }
  throw Error("Report did not complete");
}
const managed = async (action, body) => checked(await fetch(`${base}/__managed/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
async function checkReplay(action, input, original) {
  const replay = await managed(action, input);
  assert.deepEqual(replay.record, original.record);
  if (original.receipt === null) assert.equal(replay.receipt, null);
  else assert.deepEqual(replay.receipt.receipts, original.receipt.receipts);
}
try {
  await start(oldProject);
  const run = await draft("code-rollback-fixture", Date.now() + 3600000);
  await stop();
  env.CFLAG_MANAGED_RUN = JSON.stringify({ flagKey: run.flagKey, runId: run.runId, policyRevision: run.revision, startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs, coveragePct: run.coveragePct, conversionEvent: run.conversionEvent, project: run.project, environment: run.environment });
  await start(oldProject);
  let userId;
  for (let i = 0; i < 100 && !userId; i++) {
    const candidate = `rollback-subject-${i}`;
    if ((await managed("evaluate", { userId: candidate })).enrollment) userId = candidate;
  }
  assert(userId, "Synthetic policy should enroll at least one test subject");
  const oldInput = { operationId: "before-upgrade", userId };
  const oldExperience = await managed("experience", oldInput);
  assert.equal(oldExperience.receipt.inserted, 1);
  const oldConversionInput = { operationId: "before-upgrade-conversion", experienceOperationId: oldInput.operationId };
  const oldConversion = await managed("conversion", oldConversionInput);
  assert.equal(oldConversion.receipt.inserted, 1);
  const oldBaselineInput = { operationId: "before-upgrade-no-identity" };
  const oldBaseline = await managed("experience", oldBaselineInput);
  assert.equal(oldBaseline.record.decision.reason, "missing_identity");
  assert.equal(oldBaseline.receipt, null);
  const oldBaselineConversionInput = { operationId: "before-upgrade-baseline-conversion", experienceOperationId: oldBaselineInput.operationId };
  const oldBaselineConversion = await managed("conversion", oldBaselineConversionInput);
  assert.equal(oldBaselineConversion.record.captureStatus, "not_enrolled");
  assert.equal(oldBaselineConversion.receipt, null);
  const oldJob = await submit(run, "before-upgrade-report");
  await completed(oldJob);
  const oldSnapshot = await checked(await request(`/v1/runs/${run.runId}/reports/latest`));
  const oldSnapshotRows = await catalog(`SELECT id, record FROM report_snapshots WHERE id = '${oldSnapshot.snapshotId}'`);
  assert.equal(oldSnapshotRows.length, 1);
  const oldFacts = await facts(run.runId, "SELECT producer_id,event_id,seq,digest FROM facts ORDER BY seq");
  assert.equal(oldFacts.length, 2);
  await stop();

  await start(candidateProject);
  assert.deepEqual((await checked(await request(`/v1/runs/${run.runId}`))).confirmedPolicy, run.confirmedPolicy);
  assert.deepEqual(await checked(await request(`/v1/runs/${run.runId}/reports/latest`)), oldSnapshot);
  assert.deepEqual(await catalog(`SELECT id, record FROM report_snapshots WHERE id = '${oldSnapshot.snapshotId}'`), oldSnapshotRows);
  await checkReplay("experience", oldInput, oldExperience);
  await checkReplay("conversion", oldConversionInput, oldConversion);
  await checkReplay("experience", oldBaselineInput, oldBaseline);
  await checkReplay("conversion", oldBaselineConversionInput, oldBaselineConversion);
  const newInput = { operationId: "during-upgrade", userId };
  const newExperience = await managed("experience", newInput);
  assert.equal(newExperience.receipt.inserted, 1);
  const newConversionInput = { operationId: "during-upgrade-conversion", experienceOperationId: newInput.operationId };
  const newConversion = await managed("conversion", newConversionInput);
  assert.equal(newConversion.receipt.inserted, 1);
  const newBaselineInput = { operationId: "during-upgrade-no-identity" };
  const newBaseline = await managed("experience", newBaselineInput);
  assert.equal(newBaseline.record.decision.reason, "missing_identity");
  assert.equal(newBaseline.receipt, null);
  const newBaselineConversionInput = { operationId: "during-upgrade-baseline-conversion", experienceOperationId: newBaselineInput.operationId };
  const newBaselineConversion = await managed("conversion", newBaselineConversionInput);
  assert.equal(newBaselineConversion.record.captureStatus, "not_enrolled");
  assert.equal(newBaselineConversion.receipt, null);
  const newJob = await submit(run, "during-upgrade-report");
  await completed(newJob);
  const newSnapshot = await checked(await request(`/v1/runs/${run.runId}/reports/latest`));
  assert.notEqual(newSnapshot.snapshotId, oldSnapshot.snapshotId);
  assert(newSnapshot.factWatermark > oldSnapshot.factWatermark);
  const newSnapshotRows = await catalog(`SELECT id, record FROM report_snapshots WHERE id = '${newSnapshot.snapshotId}'`);
  assert.equal(newSnapshotRows.length, 1);
  const candidateFacts = await facts(run.runId, "SELECT producer_id,event_id,seq,digest FROM facts ORDER BY seq");
  assert.equal(candidateFacts.length, 4);
  assert.deepEqual(candidateFacts.slice(0, 2), oldFacts);
  assert.equal((await request(`/v1/runs/${run.runId}/retention`)).status, 404);
  if (expectRetentionSchema) assert.equal((await facts(run.runId, "SELECT * FROM retired_run")).length, 0);
  await stop();

  await start(oldProject);
  assert.deepEqual((await checked(await request(`/v1/runs/${run.runId}`))).confirmedPolicy, run.confirmedPolicy);
  assert.deepEqual(await checked(await request(`/v1/runs/${run.runId}/reports/latest`)), newSnapshot);
  assert.deepEqual(await catalog(`SELECT id, record FROM report_snapshots WHERE id = '${oldSnapshot.snapshotId}'`), oldSnapshotRows);
  assert.deepEqual(await catalog(`SELECT id, record FROM report_snapshots WHERE id = '${newSnapshot.snapshotId}'`), newSnapshotRows);
  assert.deepEqual(await facts(run.runId, "SELECT producer_id,event_id,seq,digest FROM facts ORDER BY seq"), candidateFacts);
  await checkReplay("experience", oldInput, oldExperience);
  await checkReplay("conversion", oldConversionInput, oldConversion);
  await checkReplay("experience", oldBaselineInput, oldBaseline);
  await checkReplay("conversion", oldBaselineConversionInput, oldBaselineConversion);
  await checkReplay("experience", newInput, newExperience);
  await checkReplay("conversion", newConversionInput, newConversion);
  await checkReplay("experience", newBaselineInput, newBaseline);
  await checkReplay("conversion", newBaselineConversionInput, newBaselineConversion);
  assert.equal((await checked(await request(oldJob.statusUrl))).state, "complete");
  assert.equal((await checked(await request(newJob.statusUrl))).state, "complete");
  assert.equal(cleanRevision(oldProject), oldRevision);
  assert.equal(cleanRevision(candidateProject), candidateRevision);
  console.log(JSON.stringify({ result: "PASS", baseline: oldRevision, candidate: candidateRevision, scope: "local upgrade/downgrade with retention disabled", retentionSchemaChecked: expectRetentionSchema, checks: ["policy", "experience, conversion and missing-identity replay", "facts", "report jobs", "immutable snapshots"] }));
} finally {
  await stop(); await new Promise(resolve => proxy.close(resolve)); await rm(root, { recursive: true, force: true });
}
