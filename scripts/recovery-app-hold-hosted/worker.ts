import { RecoveryAdmission } from "../../workers/recovery/admission";
import type { Capture } from "../../workers/api";
import type { ReportRunner } from "../../workers/report";

export class SyntheticAdmission extends RecoveryAdmission { async restart() { this.ctx.abort("synthetic app-hold restart"); } }
interface Env { GATE: DurableObjectNamespace<SyntheticAdmission>; API: Fetcher; APP: Fetcher; CAPTURE: Service<Capture>; REPORT: Service<ReportRunner>; REHEARSAL_NAME: string }
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/__rehearsal_identity" && request.method === "GET") return Response.json({ worker: env.REHEARSAL_NAME });
    if (request.method !== "POST") return new Response("not found", { status: 404 });
    const gate = env.GATE.getByName("recovery/synthetic/local");
    const body = await request.json() as { generation?: number; id?: string };
    if (path === "/status") return Response.json(await gate.status());
    if (path === "/open") return Response.json({ opened: typeof body.generation === "number" && await gate.open(body.generation) });
    if (path === "/hold") return Response.json(await gate.hold());
    if (path === "/begin") return Response.json({ operation: await gate.begin("control") });
    if (path === "/finish") return Response.json({ finished: typeof body.id === "string" && await gate.finish(body.id) });
    if (path === "/outstanding") return Response.json(await gate.outstanding());
    if (path === "/restart") { await gate.restart(); return new Response(null, { status: 204 }); }
    if (path === "/api") return env.API.fetch("https://synthetic.invalid/not-found", { method: "GET" });
    if (path === "/app") return env.APP.fetch("https://synthetic.invalid/__managed/experience", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    if (path === "/capture") {
      try { return Response.json({ result: await env.CAPTURE.append("unknown", []) }); }
      catch (error) { if (error instanceof Error && error.message.includes("Recovery hold")) return Response.json({ error: "Recovery hold" }, { status: 503 }); throw error; }
    }
    if (path === "/initialize") return Response.json({ initialized: await env.CAPTURE.testInitializeRecoveryCatalog() });
    if (path === "/report") {
      try { await env.REPORT.run("00000000-0000-4000-8000-000000000000"); return Response.json({ completed: true }); }
      catch (error) { if (error instanceof Error && error.message.includes("Recovery hold")) return Response.json({ error: "Recovery hold" }, { status: 503 }); throw error; }
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
