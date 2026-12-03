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
async function req(path, method = "GET", body, key = "read") {
  return fetch(base + path, { method, headers: { "Cf-Access-Jwt-Assertion": token, "Idempotency-Key": key, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function checked(response, status = 200) { assert.equal(response.status, status, await response.clone().text()); return response.json(); }
async function gate(action, args = {}) { return checked(await req("/__poc/recovery-admission", "POST", { action, ...args })); }
const explorer = `${base}/cdn-cgi/local/explorer/api`;
async function query(namespace, object, sql) {
  const response = await fetch(`${explorer}/workers/durable_objects/namespaces/${namespace}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: object, queries: [{ sql }] }) });
  return (await checked(response)).result[0].rows;
}
const catalog = sql => query("cflag-api-ExperimentCatalog", "catalog/cflag/local", sql);
const facts = (id, sql) => query("cflag-api-ExperimentFacts", `facts/cflag/local/${id}`, sql);
const ops = sql => query("cflag-fixture-FixtureOperations", "cflag/local", sql);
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
  assert.deepEqual(await gate("hold"), { state: "draining", generation: 1, active: 1 });
  assert.equal(await gate("open", { generation: 1 }), false);
  await stop(); await start();
  assert.deepEqual(await gate("outstanding"), pending);
  assert.equal((await catalog(`SELECT run_id FROM retention_intents WHERE run_id = '${run.runId}'`)).length, 1);
  assert.equal((await facts(run.runId, "SELECT * FROM facts")).length, 1);
  // Local-only simulation: resolve the known unassigned fixture record after inspection.
  await ops("DELETE FROM operations WHERE id = 'unknown-op'");
  assert.equal(await gate("finish", { id: pending.operations[0].id }), true);
  assert.deepEqual(await gate("status"), { state: "held", generation: 1, active: 0 });
  // The test gate does not itself check the still-pending retirement intent.
  assert.equal((await catalog(`SELECT run_id FROM retention_intents WHERE run_id = '${run.runId}'`)).length, 1);
  assert.equal(await gate("open", { generation: 1 }), true);
  assert.deepEqual(await checked(await req(`/v1/runs/${run.runId}/retention`, "POST", attest, "retire")), { status: "retired" });
  assert.equal((await catalog(`SELECT run_id FROM retention_intents WHERE run_id = '${run.runId}'`)).length, 0);
  assert.equal((await catalog(`SELECT run_id FROM retention_tombstones WHERE run_id = '${run.runId}'`)).length, 1);
  assert.equal((await facts(run.runId, "SELECT * FROM facts")).length, 0);
  console.log("PASS local interrupted retention remains draining across restart and completes after simulated resolution");
} catch (error) { console.error(output); throw error; }
finally { await stop(); await new Promise(resolve => proxy.close(resolve)); await rm(root, { recursive: true, force: true }); }
