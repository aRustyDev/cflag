import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { authorizeApp } from "../workers/fixture/access.ts";

// Sends no token or credentials to the issuer: only its public key endpoint is
// fetched. The assertion is synthetic and is checked entirely in this process.
const issuer = process.env.CFLAG_ACCESS_ISSUER ?? "";
const url = new URL(issuer);
assert.equal(url.protocol, "https:");
assert.equal(url.origin, issuer);
assert(url.hostname.endsWith(".cloudflareaccess.com") && !url.username && !url.password && !url.port);
const { privateKey } = await generateKeyPair("RS256");
const assertion = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "cflag-synthetic-nonexistent-key" })
  .setIssuer(issuer).setAudience("cflag-synthetic-audience").setSubject("synthetic-subject").setExpirationTime("5m").sign(privateKey);
const request = new Request("https://app.example.test/", { headers: { "Cf-Access-Jwt-Assertion": assertion } });
const env = { CFLAG_ENVIRONMENT: "production", CFLAG_TEST_FAULTS: false, CFLAG_APP_ACCESS_ISSUER: issuer, CFLAG_APP_ACCESS_AUDIENCE: "cflag-synthetic-audience" };
const originalFetch = globalThis.fetch;
let status, keyCount = 0;
globalThis.fetch = async (input, options) => {
  const endpoint = new URL(String(input));
  assert.equal(endpoint.href, new URL("/cdn-cgi/access/certs", issuer).href);
  const response = await originalFetch(input, options);
  status = response.status;
  if (response.ok) {
    const body = await response.clone().json();
    keyCount = Array.isArray(body.keys) ? body.keys.length : 0;
  }
  return response;
};
try {
  const result = await authorizeApp(request, env);
  assert.equal(status, 200, "public Access signing keys were not available");
  assert(keyCount > 0, "public Access key set was empty");
  assert.equal(result?.status, 401, "an unknown synthetic signing key must be rejected");
  console.log(JSON.stringify({ result: "PASS", keyEndpointStatus: status, keyCount, syntheticUnknownKeyStatus: result.status,
    limitation: "No live Access assertion or application policy was exercised." }));
} finally {
  globalThis.fetch = originalFetch;
}
