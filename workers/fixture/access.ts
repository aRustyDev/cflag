import { createLocalJWKSet, createRemoteJWKSet, customFetch, errors, jwtVerify, type JSONWebKeySet } from "jose";

type AccessEnv = {
  CFLAG_ENVIRONMENT?: string;
  CFLAG_TEST_FAULTS: boolean;
  CFLAG_APP_ACCESS_TEST_GATE?: boolean;
  CFLAG_APP_ACCESS_ISSUER?: string;
  CFLAG_APP_ACCESS_AUDIENCE?: string;
  CFLAG_APP_ACCESS_TEST_JWKS?: JSONWebKeySet | null;
};

class SigningKeysUnavailable extends Error {}
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
function remoteKeys(issuer: string) {
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), {
      [customFetch]: async (url, options) => {
        try {
          const response = await fetch(url, options);
          if (response.status !== 200) throw new Error("Signing key endpoint unavailable");
          return response;
        } catch (cause) { throw new SigningKeysUnavailable("Could not fetch Access signing keys", { cause }); }
      },
    });
    keySets.set(issuer, keys);
  }
  return keys;
}

/** The test key override is reachable only in the explicit local test profile. */
export async function authorizeApp(request: Request, env: AccessEnv): Promise<Response | null> {
  const localTest = env.CFLAG_ENVIRONMENT === "local" && env.CFLAG_TEST_FAULTS && env.CFLAG_APP_ACCESS_TEST_GATE;
  if (env.CFLAG_ENVIRONMENT !== "production" && !localTest) return null;
  const fail = (status: number) => new Response(status === 503 ? "Access unavailable" : "Unauthorized", { status, headers: { "Cache-Control": "no-store" } });
  const issuer = env.CFLAG_APP_ACCESS_ISSUER, audience = env.CFLAG_APP_ACCESS_AUDIENCE;
  if (!issuer || !audience) return fail(503);
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return fail(401);
  try {
    const keys = localTest && env.CFLAG_APP_ACCESS_TEST_JWKS ? createLocalJWKSet(env.CFLAG_APP_ACCESS_TEST_JWKS) : remoteKeys(issuer);
    const { payload } = await jwtVerify(token, keys, { issuer, audience, algorithms: ["RS256"], requiredClaims: ["sub", "exp"] });
    if (typeof payload.sub !== "string" || (payload.sub === "" && (payload.type !== "app" || typeof payload.common_name !== "string" || !payload.common_name.trim()))) return fail(401);
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const origin = request.headers.get("Origin");
      if ((origin && origin !== new URL(request.url).origin) || (request.headers.has("Cookie") && !origin && payload.sub !== "")) {
        return new Response("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });
      }
    }
    return null;
  } catch (error) {
    if (error instanceof SigningKeysUnavailable || error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid || (error instanceof errors.JOSEError && error.code === "ERR_JOSE_GENERIC")) return fail(503);
    return fail(401);
  }
}
