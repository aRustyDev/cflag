import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

// This deliberately exercises only disposable local persistence, not hosted DO PITR.
const root = await mkdtemp(join(tmpdir(), "cflag-recovery-"));
const state = join(root, "primary"), backup = join(root, "checkpoint"), evidence = join(root, "receipts.json");
const base = "http://127.0.0.1:18828", appId = "0000000000000000000000000000cf34";
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com", audience = "fixture-audience";
const sign = subject => new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject(subject).setExpirationTime("1h").sign(privateKey);
const token = await sign("fixture-operator");
const executor = await sign("fixture-executor");
const approver = await sign("fixture-approver");
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-operator", "service:fixture-operator"]), CFLAG_AUTHORITY_ENABLED: "1", CFLAG_AUTHORITY_BOOTSTRAP: "fixture-operator", CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", FLAGSHIP_APP_ID: appId, FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18829", CFLAG_STATE_DIR: state, CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
let server, output = "", launch = 0;
const proxy = createServer(async (incoming, outgoing) => {
  try {
    const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
    const response = await fetch(base + incoming.url, { method: incoming.method, headers: { "content-type": "application/json" }, body: incoming.method === "GET" ? undefined : Buffer.concat(chunks) });
    outgoing.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
  } catch { outgoing.writeHead(503).end(); }
});
await new Promise(resolve => proxy.listen(18829, "127.0.0.1", resolve));
let ingressOpen = false;
const ingress = createServer(async (incoming, outgoing) => {
  if (!ingressOpen) { outgoing.writeHead(503).end("recovery hold"); return; }
  try {
    const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
    const response = await fetch(base + incoming.url, { method: incoming.method, headers: { "Cf-Access-Jwt-Assertion": token, "content-type": "application/json" }, body: incoming.method === "GET" ? undefined : Buffer.concat(chunks) });
    outgoing.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
  } catch { outgoing.writeHead(503).end(); }
});
await new Promise(resolve => ingress.listen(18830, "127.0.0.1", resolve));
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18828"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
async function request(path, method = "GET", body, key = "read", assertion = executor) {
  return fetch(base + path, { method, headers: { "Cf-Access-Jwt-Assertion": assertion, "Idempotency-Key": key, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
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
  const run = await checked(await request("/v1/runs", "POST", { flagKey, startsAtMs: Date.now() - 60000, endsAtMs, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" }, `draft-${flagKey}`), 201);
  const approval = await checked(await request(`/v1/runs/${run.runId}/approvals`, "POST", { expectedRevision: run.revision }, `approve-${flagKey}`, approver), 201);
  const confirmed = await checked(await request(`/v1/runs/${run.runId}/publish`, "POST", { expectedRevision: run.revision, approvalId: approval.approvalId }, `publish-${flagKey}`));
  assert.equal(confirmed.publicationState, "confirmed"); return confirmed;
}
const capture = async (runId, event, receiptTime) => checked(await fetch(`${base}/__poc/capture`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId, events: [event], testReceiptTime: receiptTime }) }));
async function submit(run, key, lostKickoff = false) {
  const response = await fetch(`${base}/v1/runs/${run.runId}/report-jobs`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": executor, "Idempotency-Key": key, "content-type": "application/json", ...(lostKickoff ? { "X-Cflag-Test-Fault": "lost-kickoff" } : {}) }, body: "{}" });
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
const canonical = value => value === null || typeof value !== "object" ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
const digest = value => createHash("sha256").update(canonical(value)).digest("hex");
async function flag(run) {
  const body = await checked(await fetch(`${explorer}/flagship/apps/${appId}/flags/${run.flagKey}`));
  const f = body.result;
  return { key: f.key, enabled: f.enabled, default_variation: f.default_variation, variations: f.variations, rules: f.rules.map(r => ({ priority: r.priority, conditions: r.conditions, serve_variation: r.serve_variation, rollout: r.rollout })) };
}
function mayReopen({ policyOk, checkpointOk, authorityOk, unaccountedReceipts }) { return policyOk && checkpointOk && authorityOk && unaccountedReceipts.length === 0; }

try {
  await start();
  await checked(await request("/v1/authority/grants", "PUT", { actor: "fixture-executor", roles: ["operator"] }, "grant-executor", token));
  await checked(await request("/v1/authority/grants", "PUT", { actor: "fixture-approver", roles: ["approver"] }, "grant-approver", token));
  const finalRun = await draft("recovery-final", Date.now() + 15000);
  const activeRun = await draft("recovery-active", Date.now() + 3600000);
  const finalFact = { schemaVersion: 1, eventId: "checkpoint-final", kind: "exposure", subjectKey: "synthetic-final", policyRevision: finalRun.revision, occurredAtMs: finalRun.startsAtMs + 1000, arm: "control" };
  const activeFact = { ...finalFact, eventId: "checkpoint-active", subjectKey: "synthetic-active", policyRevision: activeRun.revision, occurredAtMs: activeRun.startsAtMs + 1000 };
  const finalReceipt = await capture(finalRun.runId, finalFact);
  const activeReceipt = await capture(activeRun.runId, activeFact);
  assert.equal(finalReceipt.inserted, 1); assert.equal(activeReceipt.inserted, 1);
  const interim = await submit(finalRun, "pre-final-report"); await completed(interim);
  while (Date.now() <= finalRun.finalizeAtMs) await delay(250);
  const finalJob = await submit(finalRun, "final-report"); const finalStatus = await completed(finalJob);
  const snapshot = await checked(await request(`/v1/runs/${finalRun.runId}/reports/latest`));
  assert.equal(snapshot.phase, "final"); assert.equal(snapshot.factWatermark, finalReceipt.receipts[0].sequence);
  assert.equal(snapshot.snapshotId, finalStatus.snapshotId);
  assert.equal(digest(await flag(finalRun)), finalRun.confirmedPolicy.digest);
  assert.equal(digest(await flag(activeRun)), activeRun.confirmedPolicy.digest);
  const pendingJob = await submit(activeRun, "pending-report", true);
  assert.equal((await checked(await request(pendingJob.statusUrl))).state, "pending");
  const checkpointAt = Date.now();
  await writeFile(evidence, JSON.stringify({ finalReceipt, activeReceipt, snapshot, finalJob, pendingJob, finalRun, activeRun }), { mode: 0o600 });
  await stop(); await cp(state, backup, { recursive: true });
  await start();
  await checked(await request("/v1/authority/grants", "PUT", { actor: "fixture-executor", roles: [] }, "revoke-after-checkpoint", token));
  const authoritativeGrant = await catalog("SELECT roles, version FROM authority_grants WHERE actor = 'fixture-executor'");
  assert.deepEqual(authoritativeGrant, [["[]", 2]]);
  assert.equal((await request(`/v1/runs/${finalRun.runId}`)).status, 403);
  const laterFact = { ...activeFact, eventId: "after-checkpoint", subjectKey: "synthetic-later" };
  const laterReceipt = await capture(activeRun.runId, laterFact);
  assert.equal(laterReceipt.inserted, 1);
  const independent = JSON.parse(await readFile(evidence, "utf8")); independent.laterReceipt = laterReceipt; independent.authoritativeGrant = authoritativeGrant;
  await writeFile(evidence, JSON.stringify(independent), { mode: 0o600 });
  await stop(); await rm(state, { recursive: true });
  const restoreStarted = performance.now(); await cp(backup, state, { recursive: true }); await start();
  assert.equal((await fetch(`http://127.0.0.1:18830/v1/runs/${finalRun.runId}`)).status, 503);
  const persisted = JSON.parse(await readFile(evidence, "utf8"));
  const restoredGrant = await catalog("SELECT roles, version FROM authority_grants WHERE actor = 'fixture-executor'");
  assert.deepEqual(restoredGrant, [[JSON.stringify(["operator"]), 1]]);
  assert.notDeepEqual(restoredGrant, persisted.authoritativeGrant);
  let authorityOk = JSON.stringify(restoredGrant) === JSON.stringify(persisted.authoritativeGrant);
  assert.equal(authorityOk, false);
  assert.equal((await request(`/v1/runs/${finalRun.runId}`)).status, 200);
  assert.equal(mayReopen({ policyOk: true, checkpointOk: true, authorityOk, unaccountedReceipts: [] }), false);
  assert.equal((await fetch(`http://127.0.0.1:18830/v1/runs/${finalRun.runId}`)).status, 503);
  const restoredFinal = await checked(await request(`/v1/runs/${finalRun.runId}`));
  const restoredActive = await checked(await request(`/v1/runs/${activeRun.runId}`));
  assert.deepEqual(restoredFinal.confirmedPolicy, persisted.finalRun.confirmedPolicy);
  assert.deepEqual(restoredActive.confirmedPolicy, persisted.activeRun.confirmedPolicy);
  const restoredFlag = await flag(restoredFinal);
  const policyOk = digest(restoredFlag) === restoredFinal.confirmedPolicy.digest && digest(await flag(restoredActive)) === restoredActive.confirmedPolicy.digest;
  assert(policyOk);
  assert.equal(mayReopen({ policyOk: digest({ ...restoredFlag, enabled: false }) === restoredFinal.confirmedPolicy.digest, checkpointOk: true, authorityOk: true, unaccountedReceipts: [] }), false);
  assert.equal((await fetch(`http://127.0.0.1:18830/v1/runs/${finalRun.runId}`)).status, 503);
  const restoredSnapshot = await checked(await request(`/v1/runs/${finalRun.runId}/reports/latest`));
  assert.deepEqual(restoredSnapshot, persisted.snapshot);
  assert.deepEqual(await checked(await request(finalJob.statusUrl)), finalStatus);
  assert.deepEqual(await submit(restoredFinal, "final-report"), persisted.finalJob);
  assert.deepEqual(await submit(restoredActive, "pending-report", true), persisted.pendingJob);
  assert.equal((await checked(await request(pendingJob.statusUrl))).state, "pending");
  const scheduled = await checked(await fetch(`${explorer}/local/scheduled?worker=cflag-report`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cron: "*/15 * * * *", scheduled_time: Date.now() }) }));
  assert.equal(scheduled.result.outcome, "ok");
  assert.equal((await completed(pendingJob)).state, "complete");
  const columns = "SELECT producer_id,event_id,seq,policy_revision,kind,subject_key,occurred_at_ms,arm,digest FROM facts ORDER BY seq";
  const finalRows = await facts(finalRun.runId, columns);
  const activeRows = await facts(activeRun.runId, columns);
  assert.deepEqual(finalRows.map(row => row[1]), [finalFact.eventId]);
  assert.deepEqual(activeRows.map(row => row[1]), [activeFact.eventId]);
  assert.equal((await catalog(`SELECT id FROM report_snapshots WHERE id = '${snapshot.snapshotId}'`)).length, 1);
  const normalized = fact => ({ schemaVersion: 1, eventId: fact.eventId, occurredAtMs: fact.occurredAtMs, subjectKey: fact.subjectKey, policyRevision: fact.policyRevision, kind: fact.kind, arm: fact.arm });
  for (const [row, fact] of [[finalRows[0], finalFact], [activeRows[0], activeFact]]) {
    assert.deepEqual(row.slice(1, 8), [fact.eventId, 1, fact.policyRevision, fact.kind, fact.subjectKey, fact.occurredAtMs, fact.arm]);
    assert.equal(row[8], createHash("sha256").update(JSON.stringify(normalized(fact))).digest("hex"));
  }
  const reanalysis = await checked(await fetch(`${base}/__poc/managed-aggregate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: finalRun.runId, asOfMs: snapshot.asOfMs, maxSequence: snapshot.factWatermark }) }));
  assert.equal(reanalysis.ok, true); assert.deepEqual(reanalysis.aggregate, snapshot.aggregate);
  const finalRetry = await capture(finalRun.runId, finalFact);
  const activeRetry = await capture(activeRun.runId, activeFact);
  assert.equal(finalRetry.duplicates, 1); assert.deepEqual(finalRetry.receipts, persisted.finalReceipt.receipts);
  assert.equal(activeRetry.duplicates, 1); assert.deepEqual(activeRetry.receipts, persisted.activeReceipt.receipts);
  const missing = persisted.laterReceipt.receipts.filter(receipt => !activeRows.some(row => row[0] === receipt.producerId && row[1] === receipt.eventId && row[2] === receipt.sequence));
  assert.equal(missing.length, 1);
  await checked(await request("/v1/authority/grants", "PUT", { actor: "fixture-executor", roles: [] }, "reconcile-revocation", token));
  const reconciledGrant = await catalog("SELECT roles, version FROM authority_grants WHERE actor = 'fixture-executor'");
  assert.deepEqual(reconciledGrant, persisted.authoritativeGrant);
  assert.equal((await request(`/v1/runs/${finalRun.runId}`)).status, 403);
  authorityOk = JSON.stringify(reconciledGrant) === JSON.stringify(persisted.authoritativeGrant);
  assert.equal(authorityOk, true);
  assert.equal(mayReopen({ policyOk, checkpointOk: true, authorityOk, unaccountedReceipts: missing }), false);
  assert.equal((await fetch(`http://127.0.0.1:18830/v1/runs/${finalRun.runId}`)).status, 503);
  // In this disposable exercise only, an explicit operator loss decision accounts for the later receipt.
  const acceptedLoss = missing.map(receipt => ({ ...receipt, disposition: "outside_checkpoint_accepted" }));
  assert.equal(acceptedLoss.length, 1);
  ingressOpen = mayReopen({ policyOk, checkpointOk: true, authorityOk, unaccountedReceipts: [] });
  assert.equal(ingressOpen, true);
  assert.equal((await fetch(`http://127.0.0.1:18830/v1/runs/${finalRun.runId}`)).status, 200);
  const restoreMs = Math.round(performance.now() - restoreStarted);
  const checkpointAgeMs = Date.now() - checkpointAt;
  assert(restoreMs < 3600000 && checkpointAgeMs < 3600000);
  console.log(JSON.stringify({ result: "PASS", mechanism: "quiesced isolated local persistence checkpoint", checkpointAt, checkpointAgeMs, restoreMs, targetRpoMs: 3600000, targetRtoMs: 3600000, finalSnapshot: snapshot.snapshotId, finalWatermark: snapshot.factWatermark, preservedReceipts: 2, laterAcknowledgedReceiptsOutsideCheckpoint: missing.length, unresolvedPolicyAndReceiptHold: true, staleAuthorityHeldAndReconciled: true }));
} finally {
  ingressOpen = false; await stop(); await new Promise(resolve => ingress.close(resolve)); await new Promise(resolve => proxy.close(resolve)); await rm(root, { recursive: true, force: true });
}
