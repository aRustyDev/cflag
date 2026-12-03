import api, { Capture } from "../../workers/api";
import app from "../../workers/fixture";
import report, { ReportRunner } from "../../workers/report";

// No application, catalog, fact, Flagship, or scheduler bindings are present.
// This synthetic Worker has no public route and is not a production control.
export { Capture, ReportRunner };
type Env = { CFLAG_ENVIRONMENT: string; CFLAG_PRODUCTION_RELEASE_HOLD: boolean; CAPTURE: Service<Capture>; REPORT: Service<ReportRunner> };
async function rejected(action: () => Promise<unknown>): Promise<boolean> {
  try { await action(); return false; } catch (error) { return error instanceof Error && error.message.includes("Production release hold"); }
}
function failOnMissingBinding<T extends object>(env: Env): T {
  return new Proxy({} as T, { get(_target, key) {
    if (key in env) return Reflect.get(env, key);
    throw new Error(`Unexpected synthetic binding access: ${String(key)}`);
  } });
}
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/check") return new Response("Not found", { status: 404 });
    if (env.CFLAG_ENVIRONMENT !== "production" || env.CFLAG_PRODUCTION_RELEASE_HOLD !== true) throw new Error("Invalid synthetic hold settings");
    const req = new Request("https://synthetic.invalid/", { method: "POST" });
    const apiStatus = (await api.fetch(req, failOnMissingBinding<Parameters<typeof api.fetch>[1]>(env), ctx)).status;
    const appStatus = (await app.fetch(req, failOnMissingBinding<Parameters<typeof app.fetch>[1]>(env))).status;
    const capture = await rejected(() => env.CAPTURE.append("synthetic", []));
    const metric = await rejected(() => env.CAPTURE.conversionMetric("synthetic"));
    const run = await rejected(() => env.REPORT.run("synthetic"));
    const aggregate = await rejected(() => env.REPORT.aggregate("synthetic", 0, 0));
    const scheduled = await rejected(() => report.scheduled({ scheduledTime: 0, cron: "* * * * *" } as ScheduledController, failOnMissingBinding<Parameters<typeof report.scheduled>[1]>(env)));
    const results = { apiStatus, appStatus, capture, metric, run, aggregate, scheduled };
    return Response.json(results, { status: apiStatus === 503 && appStatus === 503 && capture && metric && run && aggregate && scheduled ? 200 : 500 });
  },
} satisfies ExportedHandler<Env>;
