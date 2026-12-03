import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { authorizeApp } from "../workers/fixture/access.ts";

// Synthetic keys and a controlled fetch verify the actual production branch;
// this does not connect to a Cloudflare Access account or prove policy routing.
const trusted = await generateKeyPair("RS256", { extractable: true });
const untrusted = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(trusted.publicKey), kid: "test-key", alg: "RS256", use: "sig" };
const rogueJwk = { ...await exportJWK(untrusted.publicKey), kid: "test-key", alg: "RS256", use: "sig" };
const issuer = "https://team.example.test", audience = "synthetic-app-audience";
const request = (token, extra = {}) => new Request("https://app.example.test/__managed/experience", {
  method: "POST", headers: { ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}), ...extra },
});
const token = async ({ key = trusted.privateKey, iss = issuer, aud = audience, sub = "human-subject", exp = "1h", claims = {} } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setIssuer(iss).setAudience(aud).setSubject(sub).setExpirationTime(exp).sign(key);
const env = { CFLAG_ENVIRONMENT: "production", CFLAG_TEST_FAULTS: true, CFLAG_APP_ACCESS_TEST_GATE: true,
  CFLAG_APP_ACCESS_ISSUER: issuer, CFLAG_APP_ACCESS_AUDIENCE: audience, CFLAG_APP_ACCESS_TEST_JWKS: { keys: [rogueJwk] } };
const originalFetch = globalThis.fetch;
const fetched = [];
globalThis.fetch = async input => {
  const url = new URL(String(input));
  fetched.push(url.href);
  if (url.origin === issuer && url.pathname === "/cdn-cgi/access/certs") return Response.json({ keys: [jwk] });
  if (url.origin === "https://unavailable.example.test" && url.pathname === "/cdn-cgi/access/certs") return new Response("unavailable", { status: 503 });
  if (url.origin === "https://invalid-keys.example.test" && url.pathname === "/cdn-cgi/access/certs") return Response.json({ keys: "invalid" });
  throw new Error("Unexpected key endpoint");
};
try {
  const human = await token();
  assert.equal(await authorizeApp(request(human), env), null);
  assert.deepEqual(fetched, [issuer + "/cdn-cgi/access/certs"]);
  assert.equal(await authorizeApp(request(await token({ sub: "", claims: { type: "app", common_name: "synthetic-service.access" } })), env), null);
  assert.equal((await authorizeApp(request(await token({ key: untrusted.privateKey })), env)).status, 401, "production must ignore local test keys");
  assert.equal((await authorizeApp(request(await token({ aud: "api-audience" })), env)).status, 401);
  assert.equal((await authorizeApp(request(await token({ iss: "https://wrong.example.test" })), env)).status, 401);
  assert.equal((await authorizeApp(request(await token({ exp: "-1h" })), env)).status, 401);
  assert.equal((await authorizeApp(request(await token({ sub: "" })), env)).status, 401);
  assert.equal((await authorizeApp(request(), env)).status, 401);
  assert.equal((await authorizeApp(request(human), { ...env, CFLAG_APP_ACCESS_AUDIENCE: "" })).status, 503);
  assert.equal((await authorizeApp(request(human, { Origin: "https://different.example.test" }), env)).status, 403);
  assert.equal((await authorizeApp(request(human, { Cookie: "CF_Authorization=synthetic" }), env)).status, 403);
  assert.equal(await authorizeApp(request(human, { Cookie: "CF_Authorization=synthetic", Origin: "https://app.example.test" }), env), null);
  assert.equal((await authorizeApp(request(await token({ iss: "https://unavailable.example.test" })), { ...env, CFLAG_APP_ACCESS_ISSUER: "https://unavailable.example.test" })).status, 503);
  assert.equal((await authorizeApp(request(await token({ iss: "https://invalid-keys.example.test" })), { ...env, CFLAG_APP_ACCESS_ISSUER: "https://invalid-keys.example.test" })).status, 503);
  assert(fetched.every(url => [issuer, "https://unavailable.example.test", "https://invalid-keys.example.test"].some(expected => url === expected + "/cdn-cgi/access/certs")));
  console.log("PASS production app assertion validation ignores test keys and fails closed when signing keys are unavailable");
} finally {
  globalThis.fetch = originalFetch;
}
