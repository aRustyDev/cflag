import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const root = await mkdtemp(join(tmpdir(), "cflag-app-access-"));
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const other = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "app-test-key", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com", audience = "fixture-app-audience";
const token = async ({ aud = audience, iss = issuer, sub = "human-subject", expiry = "1h", claims = {}, key = privateKey } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setIssuer(iss).setAudience(aud).setSubject(sub).setExpirationTime(expiry).sign(key);
const env = { ...process.env, CFLAG_ENVIRONMENT: "local", CFLAG_TEST_FAULTS: "1", CFLAG_APP_ACCESS_TEST_GATE: "1", ACCESS_ISSUER: issuer, CFLAG_APP_ACCESS_AUDIENCE: audience, CFLAG_TEST_JWKS: JSON.stringify({ keys: [jwk] }), CFLAG_STATE_DIR: join(root, "state"), CLOUDFLARE_DEV_REGISTRY_PATH: join(root, "registry") };
const base = "http://127.0.0.1:18841";
let server, output = "";
async function request(assertion, path = "/__poc/assignment", headers = {}) {
  return fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...(assertion ? { "Cf-Access-Jwt-Assertion": assertion } : {}), ...headers }, body: "{}" });
}
try {
  server = spawn(process.execPath, ["scripts/dev.mjs", "--port", "18841"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", chunk => output += chunk); server.stderr.on("data", chunk => output += chunk);
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { if ((await request()).status === 401) { ready = true; break; } } catch {}
    await delay(500);
  }
  if (!ready) throw new Error(`Server did not start: ${output}`);
  assert.equal((await request()).status, 401);
  assert.equal((await request("not-a-jwt")).status, 401);
  assert.equal((await request(await token({ aud: "api-audience" }))).status, 401);
  assert.equal((await request(await token({ iss: "https://other.cloudflareaccess.com" }))).status, 401);
  assert.equal((await request(await token({ expiry: "-1h" }))).status, 401);
  assert.equal((await request(await token({ key: other.privateKey }))).status, 401);
  assert.equal((await request(await token({ sub: "" }))).status, 401);
  const human = await token();
  assert.equal((await request(human)).status, 400, "valid human assertion should reach the handler");
  assert.equal((await request(human, "/__poc/assignment", { Origin: "https://other.example" })).status, 403);
  assert.equal((await request(human, "/__poc/assignment", { Cookie: "CF_Authorization=synthetic" })).status, 403);
  assert.equal((await request(human, "/__poc/assignment", { Cookie: "CF_Authorization=synthetic", Origin: base })).status, 400);
  assert.equal((await request(await token({ sub: "", claims: { type: "app", common_name: "synthetic-service.access" } }))).status, 400, "valid service assertion should reach the handler");
  assert.equal((await request(undefined, "/__managed/experience")).status, 401, "protected paths must fail before their handlers");
  console.log("PASS app Access assertion validation gates human and service requests and rejects invalid assertions");
} finally {
  if (server && server.exitCode === null) {
    const done = new Promise(resolve => server.once("exit", resolve));
    process.kill(-server.pid, "SIGTERM"); await done;
  }
  await rm(root, { recursive: true, force: true });
}
