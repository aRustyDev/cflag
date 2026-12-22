import assert from "node:assert/strict";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { pilotRequest } from "../workers/fixture/pilot.ts";

const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "pilot-key", alg: "RS256", use: "sig" };
const issuer = "https://pilot-access.example";
const audience = "pilot-audience";
const client = "pilot-operator.access";
const originalFetch = globalThis.fetch;
globalThis.fetch = async url => {
  assert.equal(String(url), `${issuer}/cdn-cgi/access/certs`);
  return Response.json({ keys: [jwk] });
};
const calls = [];
const env = {
  CFLAG_BENCHMARK_RUN_ID: "pilot-run", CFLAG_BENCHMARK_ISSUER: issuer,
  CFLAG_BENCHMARK_AUDIENCE: audience, CFLAG_BENCHMARK_ACTOR: client,
  CFLAG_BENCHMARK: {
    async append(runId, events) { calls.push([runId, events]); return { ok: true, inserted: 1, duplicates: 0, receipts: [] }; },
    async benchmarkStats(runId) { calls.push([runId]); return { total: 1, databaseBytes: 4096 }; },
  },
};
const sign = (actor = client, aud = audience, type = "app") => new SignJWT({ type, common_name: actor }).setProtectedHeader({ alg: "RS256", kid: "pilot-key" }).setIssuer(issuer).setAudience(aud).setExpirationTime("1h").sign(privateKey);
const makeRequest = (path, token, body) => new Request(`https://fixture.example${path}`, { method: body ? "POST" : "GET", headers: token ? { "Cf-Access-Jwt-Assertion": token } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
try {
  assert.equal((await pilotRequest(makeRequest("/__pilot/stats"), { ...env, CFLAG_BENCHMARK_RUN_ID: "" })).status, 404);
  assert.equal((await pilotRequest(makeRequest("/__pilot/stats"), env)).status, 403);
  assert.equal((await pilotRequest(makeRequest("/__pilot/stats", await sign("foreign")), env)).status, 403);
  assert.equal((await pilotRequest(makeRequest("/__pilot/stats", await sign(client, "foreign")), env)).status, 403);
  assert.equal((await pilotRequest(makeRequest("/__pilot/stats", await sign(client, audience, "user")), env)).status, 403);
  assert.equal(calls.length, 0);
  const token = await sign();
  const oversized = new Request("https://fixture.example/__pilot/capture", {
    method: "POST", headers: { "Cf-Access-Jwt-Assertion": token }, body: " ".repeat(65536) + "[]",
  });
  assert.equal((await pilotRequest(oversized, env)).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await pilotRequest(makeRequest("/__pilot/capture", token, [{ eventId: "synthetic" }]), env)).status, 200);
  const crossed = makeRequest("/__pilot/capture", token, [{ eventId: "crossed" }]);
  crossed.headers.set("X-Cflag-Benchmark-Run", "previous-run");
  assert.equal((await pilotRequest(crossed, env)).status, 409);
  const stats = await pilotRequest(makeRequest("/__pilot/stats", token), env);
  assert.equal(stats.status, 200);
  assert.equal(stats.headers.get("X-Cflag-Benchmark-Run"), "pilot-run");
  assert.deepEqual(calls, [["pilot-run", [{ eventId: "synthetic" }]], ["pilot-run"]]);
  console.log("PASS staging benchmark authentication, isolation and run binding");
} finally { globalThis.fetch = originalFetch; }
