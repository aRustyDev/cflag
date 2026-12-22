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

async function readCaptureBody(request: Request): Promise<unknown> {
  const limit = 64 * 1024;
  if (Number(request.headers.get("Content-Length")) > limit || !request.body) throw new Error("Invalid body");
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new Error("Body too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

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
  if (path === "/__pilot/stats" && request.method === "GET") {
    const runId = env.CFLAG_BENCHMARK_RUN_ID;
    return Response.json(await env.CFLAG_BENCHMARK.benchmarkStats(runId),
      { headers: { ...headers, "X-Cflag-Benchmark-Run": runId } });
  }
  if (path === "/__pilot/capture" && request.method === "POST") {
    const expectedRun = request.headers.get("X-Cflag-Benchmark-Run");
    if (expectedRun !== null && expectedRun !== env.CFLAG_BENCHMARK_RUN_ID) {
      return new Response("Benchmark run changed", { status: 409, headers });
    }
    let events: unknown;
    try { events = await readCaptureBody(request); } catch { return new Response("Invalid JSON", { status: 400, headers }); }
    const result = await env.CFLAG_BENCHMARK.append(env.CFLAG_BENCHMARK_RUN_ID, events);
    return Response.json(result, { status: result.ok ? 200 : result.error === "conflict" ? 409 : 400, headers });
  }
  return new Response("Not found", { status: 404, headers });
}
