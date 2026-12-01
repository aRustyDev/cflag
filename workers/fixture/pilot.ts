import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Capture } from "../api";

interface PilotEnv {
  CFLAG_BENCHMARK?: Service<Capture>;
  CFLAG_BENCHMARK_RUN_ID: string;
  CFLAG_BENCHMARK_ISSUER: string;
  CFLAG_BENCHMARK_AUDIENCE: string;
  CFLAG_BENCHMARK_ACTOR: string;
}

const signingKeys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export async function pilotRequest(request: Request, env: PilotEnv): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  if (!env.CFLAG_BENCHMARK || !env.CFLAG_BENCHMARK_RUN_ID || !env.CFLAG_BENCHMARK_ISSUER || !env.CFLAG_BENCHMARK_AUDIENCE || !env.CFLAG_BENCHMARK_ACTOR) return new Response("Not found", { status: 404, headers });
  try {
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!token) throw new Error("Missing assertion");
    let keys = signingKeys.get(env.CFLAG_BENCHMARK_ISSUER);
    if (!keys) {
      keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", env.CFLAG_BENCHMARK_ISSUER));
      signingKeys.set(env.CFLAG_BENCHMARK_ISSUER, keys);
    }
    const { payload } = await jwtVerify(token, keys, { issuer: env.CFLAG_BENCHMARK_ISSUER, audience: env.CFLAG_BENCHMARK_AUDIENCE, algorithms: ["RS256"], requiredClaims: ["exp"] });
    if (payload.type !== "app" || payload.common_name !== env.CFLAG_BENCHMARK_ACTOR) throw new Error("Wrong actor");
  } catch {
    return new Response("Forbidden", { status: 403, headers });
  }
  const path = new URL(request.url).pathname;
  if (path === "/__pilot/stats" && request.method === "GET") return Response.json(await env.CFLAG_BENCHMARK.benchmarkStats(env.CFLAG_BENCHMARK_RUN_ID), { headers });
  if (path === "/__pilot/capture" && request.method === "POST") {
    let events: unknown;
    try { events = await request.json(); } catch { return new Response("Invalid JSON", { status: 400, headers }); }
    const result = await env.CFLAG_BENCHMARK.append(env.CFLAG_BENCHMARK_RUN_ID, events);
    return Response.json(result, { status: result.ok ? 200 : result.error === "conflict" ? 409 : 400, headers });
  }
  return new Response("Not found", { status: 404, headers });
}
