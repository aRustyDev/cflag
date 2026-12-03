// Run against an integrated checkout containing both the recovery and retention branches.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { RETENTION_MS } from "../packages/retention/index.ts";

const root = await mkdtemp(join(tmpdir(), "cflag-recovery-retention-"));
const base = "http://127.0.0.1:18842", appId = "0000000000000000000000000000cf34";
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com", audience = "fixture-audience";
const token = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "fixture-key" }).setIssuer(issuer).setAudience(audience).setSubject("fixture-admin").setExpirationTime("1h").sign(privateKey);
const env = { ...process.env, CFLAG_ADMIN_ACTORS: JSON.stringify(["fixture-admin"]), CFLAG_TEST_FAULTS: "1", CFLAG_POC_FIXTURES: "0", CFLAG_RECOVERY_TEST_GATE: "1", CFLAG_RETENTION_ENABLED: "1", CFLAG_AUTHORITY_ENABLED: "0", CFLAG_AUTHORITY_BOOTSTRAP: "fixture-admin", FLAGSHIP_APP_ID: appId, FLAGSHIP_API_TOKEN: "local-test-token", FLAGSHIP_TEST_ORIGIN: "http://127.0.0.1:18843", CFLAG_STATE_DIR: join(root, "state"), CFLAG_PROJECT: "cflag", CFLAG_ENVIRONMENT: "local", ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }) };
for (const key of Object.keys(env)) if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_API_")) delete env[key];
let server, output = "", launch = 0;
const proxy = createServer(async (incoming, outgoing) => {
  try {
    const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
    const response = await fetch(base + incoming.url, { method: incoming.method, headers: { "content-type": "application/json" }, body: ["GET", "HEAD", "DELETE"].includes(incoming.method) ? undefined : Buffer.concat(chunks) });
    outgoing.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
  } catch { outgoing.writeHead(503).end(); }
});
await new Promise(resolve => proxy.listen(18843, "127.0.0.1", resolve));
async function start() {
  env.CLOUDFLARE_DEV_REGISTRY_PATH = join(root, `registry-${launch++}`);
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18842"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
  const done = new Promise(resolve => server.once("exit", resolve)); process.kill(-server.pid, "SIGTERM"); await done;
}
async function req(path, method = "GET", body, key = "read", extraHeaders = {}) {
  return fetch(base + path, { method, headers: { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": key, "content-type": "application/json", ...extraHeaders }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function checked(response, status = 200) { assert.equal(response.status, status, await response.clone().text()); return response.json(); }
async function gate(action, args = {}) { return checked(await req("/__poc/recovery-admission", "POST", { action, ...args })); }
async function inventory(generation) { return checked(await req("/__poc/recovery-inventory", "POST", { generation })); }
const explorer = `${base}/cdn-cgi/local/explorer/api`;
async function query(namespace, object, sql) {
  const response = await fetch(`${explorer}/workers/durable_objects/namespaces/${namespace}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: object, queries: [{ sql }] }) });
  return (await checked(response)).result[0].rows;
}
const catalog = sql => query("cflag-api-ExperimentCatalog", "catalog/cflag/local", sql);
const facts = (id, sql) => query("cflag-api-ExperimentFacts", `facts/cflag/local/${id}`, sql);
const ops = sql => query("cflag-fixture-FixtureOperations", "cflag/local", sql);
const recovery = sql => query("cflag-recovery-test-RecoveryAdmission", "recovery/cflag/local", sql);
const attest = { externalCleanupComplete: true, ingressQuiesced: true, noOutstandingObligations: true };

try {
  await start();
  assert.equal(await gate("open", { generation: 0 }), true);
  assert.equal(await checked(await req("/__poc/recovery-catalog-initialize", "POST", {})), true);
  assert.equal(await checked(await req("/__poc/recovery-fixture-initialize", "POST", {})), true);
  const now = Date.now();
  const run = await checked(await req("/v1/runs", "POST", { flagKey: "recovery-retirement", startsAtMs: now - 11 * 86400000, endsAtMs: now - 10 * 86400000, attributionMs: 1000, deliveryGraceMs: 1000, conversionEvent: "purchase" }, "draft"), 201);
  assert.equal(await checked(await req("/__poc/recovery-facts-initialize", "POST", { runId: run.runId })), true);
  const published = await checked(await req(`/v1/runs/${run.runId}/publish`, "POST", { expectedRevision: run.revision }, "publish"));
  const event = { schemaVersion: 1, eventId: "retirement-event", kind: "exposure", subjectKey: "synthetic-subject", policyRevision: published.revision, occurredAtMs: published.startsAtMs + 1000, arm: "control" };
  await checked(await req("/__poc/capture", "POST", { runId: run.runId, events: [event], testReceiptTime: published.finalizeAtMs - 1 }));
  const job = await checked(await req(`/v1/runs/${run.runId}/report-jobs`, "POST", {}, "report"), 202);
  let report;
  for (let i = 0; i < 200; i++) {
    report = await checked(await req(job.statusUrl));
    if (report.state === "complete") break;
    assert.notEqual(report.state, "failed"); await delay(100);
  }
  assert.equal(report?.state, "complete");
  const snapshot = await checked(await req(`/v1/runs/${run.runId}/reports/latest`));
  assert.equal(snapshot.phase, "final");
  assert.equal(await inventory(0), null, "inventory requires a held gate");
  assert.deepEqual(await gate("hold"), { state: "held", generation: 1, active: 0 });
  const activeInventory = await inventory(1);
  assert.equal(activeInventory.complete, false);
  assert.equal(activeInventory.catalogName, "catalog/cflag/local");
  assert.equal(activeInventory.fixtureOperationsName, "cflag/local");
  assert.deepEqual(activeInventory.runs, [{ runId: run.runId, state: "active", factsName: `facts/cflag/local/${run.runId}` }]);
  assert.equal(await inventory(0), null, "stale generation must not read the inventory");
  assert.equal(await gate("open", { generation: 1 }), true);
  await stop(); env.CFLAG_AUTHORITY_ENABLED = "1"; await start();
  assert.equal(await checked(await req("/__poc/recovery-catalog-initialize", "POST", {})), true);
  await checked(await req(`/v1/runs/${run.runId}/retention-verification`, "POST", { snapshotId: snapshot.snapshotId }));
  await catalog(`UPDATE retention_verifications SET verified_at = ${Date.now() - RETENTION_MS - 1000} WHERE run_id = '${run.runId}'`);
  await ops("INSERT INTO operations(id,digest,record,effect) VALUES ('unknown-op','c','{\"kind\":\"conversion\",\"eventId\":null}',1)");
  const removed = await fetch(`${explorer}/flagship/apps/${appId}/flags/${run.flagKey}`, { method: "DELETE" }); assert(removed.ok, await removed.text());
  const retirement = await req(`/v1/runs/${run.runId}/retention`, "POST", attest, "retire");
  assert.equal(retirement.status, 409); assert.equal((await retirement.json()).reason, "unassigned_operations");
  assert.equal((await catalog(`SELECT run_id FROM retention_intents WHERE run_id = '${run.runId}'`)).length, 1);
  assert.equal((await facts(run.runId, "SELECT * FROM facts")).length, 1);
  const pending = await gate("outstanding");
  assert.equal(pending.operations.length, 1); assert.equal(pending.operations[0].kind, "control");
  assert.deepEqual(pending.operations[0].context, { type: "retirement", runId: run.runId });
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 2, active: 1 });
  assert.equal(await gate("open", { generation: 2 }), false);
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), pending);
  assert.equal((await catalog(`SELECT run_id FROM retention_intents WHERE run_id = '${run.runId}'`)).length, 1);
  assert.equal((await facts(run.runId, "SELECT * FROM facts")).length, 1);
  // Local-only simulation: resolve the known unassigned fixture record after inspection.
  await ops("DELETE FROM operations WHERE id = 'unknown-op'");
  assert.equal(await gate("finish", { id: pending.operations[0].id }), false, "generic lease release must not clear uncertain retirement");
  assert.equal(await gate("test-complete-retirement", { id: pending.operations[0].id, runId: run.runId }), false, "pending retirement lacks completed evidence");
  assert.equal(await gate("test-complete-retirement", { id: pending.operations[0].id, runId: "wrong-run" }), false);
  assert.deepEqual(await gate("status"), { state: "draining", generation: 2, active: 1 });
  assert.equal(await gate("open", { generation: 2 }), false);
  assert.equal(await gate("test-checkpoint-start", { generation: 2, actor: "fixture", inventory: ["catalog"] }), null);
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), pending, "uncertain retirement must survive a second restart");
  assert.equal(await gate("finish", { id: pending.operations[0].id }), false);
  const retryHeaders = { "X-Cflag-Test-Retirement-Retry": pending.operations[0].id, "X-Cflag-Test-Recovery-Generation": "2" };
  assert.equal((await req(`/v1/runs/${run.runId}/retention`, "POST", attest, "retire", { ...retryHeaders, "X-Cflag-Test-Recovery-Generation": "1" })).status, 409, "stale hold must not claim the retry");
  assert.equal((await req(`/v1/runs/wrong-run/retention`, "POST", attest, "retire", retryHeaders)).status, 409, "retry must match the held run");
  assert.equal((await req(`/v1/runs/${run.runId}/retention`, "POST", attest, "retire")).status, 503, "ordinary retirement must stay blocked");
  await recovery(`DELETE FROM recovery_retirement_returned WHERE operation_id = '${pending.operations[0].id}'`);
  assert.equal((await req(`/v1/runs/${run.runId}/retention`, "POST", attest, "retire", retryHeaders)).status, 409, "an original handler without a returned marker cannot be retried");
  await recovery(`INSERT INTO recovery_retirement_returned(operation_id) VALUES ('${pending.operations[0].id}')`);
  const retryFault = process.env.CFLAG_RECOVERY_RETRY_FAULT ?? "";
  assert(["", "before", "after", "missing-intent"].includes(retryFault));
  if (retryFault === "missing-intent") await catalog(`UPDATE retention_intents SET run_id = 'missing-run' WHERE run_id = '${run.runId}'`);
  const faultHeader = retryFault === "before" ? "recovery-retry-before-handler" : retryFault === "after" ? "recovery-lost-admin-result" : null;
  const retried = await req(`/v1/runs/${run.runId}/retention`, "POST", attest, "retire", { ...retryHeaders, ...(faultHeader ? { "X-Cflag-Test-Fault": faultHeader } : {}) });
  if (retryFault) {
    assert.equal(retried.status, retryFault === "missing-intent" ? 409 : 500);
    if (retryFault === "missing-intent") {
      assert.equal((await facts(run.runId, "SELECT * FROM facts")).length, 1, "a missing intent must not start retirement");
      assert.equal((await catalog(`SELECT run_id FROM retention_tombstones WHERE run_id = '${run.runId}'`)).length, 0);
    }
    assert.deepEqual(await gate("status"), { state: "draining", generation: 2, active: 1 });
    assert.equal(await gate("test-complete-retirement", { id: pending.operations[0].id, runId: run.runId }), false, "a claimed retry cannot be released without its token");
    await stop(); await start();
    assert.equal((await req(`/v1/runs/${run.runId}/retention`, "POST", attest, "retire", retryHeaders)).status, 409, "uncertain retry remains claimed after restart");
    assert.equal(await gate("open", { generation: 2 }), false);
    assert.equal(await gate("test-checkpoint-start", { generation: 2, actor: "fixture", inventory: ["catalog"] }), null);
    const reconcile = (generation = 2, runId = run.runId) => gate("test-reconcile-retirement-retry", { id: pending.operations[0].id, runId, generation });
    assert.equal(await reconcile(1), false, "stale recovery cannot reconcile");
    assert.equal(await reconcile(2, "wrong-run"), false, "wrong run cannot reconcile");
    if (retryFault === "before" || retryFault === "missing-intent") {
      assert.equal(await reconcile(), false, "a retry without a returned marker remains held");
      assert.deepEqual(await gate("status"), { state: "draining", generation: 2, active: 1 });
      console.log("PASS interrupted local retirement retry remains held across restart");
    } else {
      await facts(run.runId, "INSERT INTO run_contract(id, contract) VALUES (1, '{}')");
      assert.equal(await reconcile(), false, "inconsistent fact evidence must block reconciliation");
      await facts(run.runId, "DELETE FROM run_contract WHERE id = 1");
      const results = await Promise.all([reconcile(), reconcile()]);
      assert.deepEqual(results.sort(), [false, true], "only one concurrent reconciliation releases the lease");
      assert.equal(await reconcile(), false, "reconciliation is not repeated");
      assert.deepEqual(await gate("status"), { state: "held", generation: 2, active: 0 });
      console.log("PASS returned local retirement retry reconciles after restart");
    }
  } else {
    assert.deepEqual(await checked(retried), { status: "retired" });
    assert.deepEqual(await gate("status"), { state: "held", generation: 2, active: 0 });
    assert.deepEqual((await inventory(2)).runs, [{ runId: run.runId, state: "retired", factsName: `facts/cflag/local/${run.runId}` }]);
    assert.equal(await gate("open", { generation: 2 }), true);
  const lost = await req(`/v1/runs/${run.runId}/retention`, "POST", attest, "retire", { "X-Cflag-Test-Fault": "recovery-lost-admin-result" });
  assert.equal(lost.status, 500, "lost result must not be treated as successful completion");
  assert.equal((await catalog(`SELECT run_id FROM retention_intents WHERE run_id = '${run.runId}'`)).length, 0);
  assert.equal((await catalog(`SELECT run_id FROM retention_tombstones WHERE run_id = '${run.runId}'`)).length, 1);
  assert.equal((await facts(run.runId, "SELECT * FROM facts")).length, 0);
  const uncertainSuccess = await gate("outstanding");
  assert.equal(uncertainSuccess.operations.length, 1);
  assert.deepEqual(uncertainSuccess.operations[0].context, { type: "retirement", runId: run.runId });
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 3, active: 1 });
  assert.equal(await gate("finish", { id: uncertainSuccess.operations[0].id }), false);
  assert.equal(await gate("open", { generation: 3 }), false);
  const checkCompletion = () => gate("test-complete-retirement", { id: uncertainSuccess.operations[0].id, runId: run.runId });
  await catalog(`UPDATE retention_tombstones SET run_id = 'other-run' WHERE run_id = '${run.runId}'`);
  assert.equal(await checkCompletion(), false, "missing catalog tombstone must block completion");
  await catalog(`UPDATE retention_tombstones SET run_id = '${run.runId}' WHERE run_id = 'other-run'`);
  await facts(run.runId, "UPDATE retired_run SET run_id = 'other-run' WHERE id = 1");
  assert.equal(await checkCompletion(), false, "mismatched fact tombstone must block completion");
  await facts(run.runId, `UPDATE retired_run SET run_id = '${run.runId}' WHERE id = 1`);
  await facts(run.runId, "INSERT INTO run_contract(id, contract) VALUES (1, '{}')");
  assert.equal(await checkCompletion(), false, "resurrected fact state must block completion");
  await facts(run.runId, "DELETE FROM run_contract WHERE id = 1");
  await ops(`UPDATE retired_runs SET run_id = 'other-run' WHERE run_id = '${run.runId}'`);
  assert.equal(await checkCompletion(), false, "missing fixture tombstone must block completion");
  await ops(`UPDATE retired_runs SET run_id = '${run.runId}' WHERE run_id = 'other-run'`);
  await ops("INSERT INTO operations(id,digest,record,effect) VALUES ('resurrected','x','{}',1)");
  assert.equal(await checkCompletion(), false, "unassigned fixture state must block completion");
  await ops("DELETE FROM operations WHERE id = 'resurrected'");
  // Stop the local runtime so the interrupted handler cannot still be running.
  // This models a known stopped process, not a hosted quiescence guarantee.
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), uncertainSuccess, "uncertain success must survive restart");
  assert.equal(await checkCompletion(), true, "matching synthetic retirement evidence releases the retained lease");
  assert.equal(await checkCompletion(), false, "a completed lease cannot be released twice");
  assert.deepEqual(await gate("status"), { state: "held", generation: 3, active: 0 });
  assert.deepEqual((await inventory(3)).runs, [{ runId: run.runId, state: "retired", factsName: `facts/cflag/local/${run.runId}` }]);
  assert.equal(await gate("open", { generation: 3 }), true);
  assert.deepEqual(await checked(await req(`/v1/runs/${run.runId}/retention`, "POST", attest, "retire")), { status: "retired" });
  assert.deepEqual((await gate("outstanding")).operations, [], "a confirmed successful retirement releases its own lease");
  assert.equal((await catalog(`SELECT run_id FROM retention_intents WHERE run_id = '${run.runId}'`)).length, 0);
  assert.equal((await catalog(`SELECT run_id FROM retention_tombstones WHERE run_id = '${run.runId}'`)).length, 1);
  assert.equal((await facts(run.runId, "SELECT * FROM facts")).length, 0);
  assert.deepEqual(await gate("hold"), { state: "held", generation: 4, active: 0 });
  assert.deepEqual((await inventory(4)).runs, [{ runId: run.runId, state: "retired", factsName: `facts/cflag/local/${run.runId}` }]);
  const quotedRecord = JSON.stringify(published).replaceAll("'", "''");
  await catalog(`INSERT INTO runs(id, flag_key, record) VALUES ('${run.runId}', 'duplicate-retired', '${quotedRecord}')`);
  assert.equal((await req("/__poc/recovery-inventory", "POST", { generation: 4 })).status, 500, "duplicate run states must fail closed");
  await catalog(`DELETE FROM runs WHERE id = '${run.runId}'`);
  const wrongScopeRecord = JSON.stringify({ ...published, runId: "scope-mismatch", project: "other" }).replaceAll("'", "''");
  await catalog(`INSERT INTO runs(id, flag_key, record) VALUES ('scope-mismatch', 'scope-mismatch', '${wrongScopeRecord}')`);
  assert.equal((await req("/__poc/recovery-inventory", "POST", { generation: 4 })).status, 500, "inconsistent record scope must fail closed");
  await catalog("DELETE FROM runs WHERE id = 'scope-mismatch'");
  await catalog("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 1001) INSERT INTO retention_tombstones(run_id, snapshot_id, verified_at, retired_at, actor) SELECT printf('overflow-%04d', i), 'synthetic', 1, 1, 'synthetic' FROM n");
  assert.equal((await req("/__poc/recovery-inventory", "POST", { generation: 4 })).status, 500, "bounded scans must never return a truncated inventory");
  await catalog("DELETE FROM retention_tombstones WHERE run_id LIKE 'overflow-%'");
  assert.deepEqual((await inventory(4)).runs, [{ runId: run.runId, state: "retired", factsName: `facts/cflag/local/${run.runId}` }]);
  console.log("PASS local held retirement retry and completed retirement reconciliation");
  }
} catch (error) { console.error(output); throw error; }
finally { await stop(); await new Promise(resolve => proxy.close(resolve)); await rm(root, { recursive: true, force: true }); }
