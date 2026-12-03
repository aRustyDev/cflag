import { localFlagshipAppId } from "./local-settings.ts";

/** Validates configuration only; deployment, Access policies and release authorization remain external gates. */
export function productionProfile(env: NodeJS.ProcessEnv) {
  function required(key: string) {
    const value = env[key]?.trim();
    if (!value) throw new Error(`Production requires ${key}`);
    if (value !== env[key]) throw new Error(`Production ${key} must not have surrounding whitespace`);
    return value;
  }
  function worker(key: string) {
    const name = required(key);
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) throw new Error(`Invalid production Worker name: ${key}`);
    if (["cflag-api", "cflag-report", "cflag-fixture", "cflag-staging-api", "cflag-staging-report", "cflag-staging-fixture"].includes(name)) throw new Error(`Production Worker name overlaps local or staging: ${key}`);
    return name;
  }
  function host(key: string) {
    const value = required(key);
    let url: URL;
    try { url = new URL(`https://${value}`); } catch { throw new Error(`Invalid production hostname: ${key}`); }
    if (url.hostname !== value || !value.includes(".") || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash || value.includes("*")) throw new Error(`Invalid production hostname: ${key}`);
    if (["cflag-stage-api.sow.foo", "cflag-stage-app.sow.foo"].includes(value)) throw new Error(`Production hostname overlaps staging: ${key}`);
    return value;
  }
  const project = required("CFLAG_PROJECT");
  const apiWorker = worker("CFLAG_PRODUCTION_API_WORKER");
  const reportWorker = worker("CFLAG_PRODUCTION_REPORT_WORKER");
  const appWorker = worker("CFLAG_PRODUCTION_APP_WORKER");
  if (new Set([apiWorker, reportWorker, appWorker]).size !== 3) throw new Error("Production Workers must be distinct");
  const apiHost = host("CFLAG_PRODUCTION_API_HOST");
  const appHost = host("CFLAG_PRODUCTION_APP_HOST");
  if (apiHost === appHost) throw new Error("Production API and app hostnames must be distinct");
  const accountId = required("FLAGSHIP_ACCOUNT_ID");
  if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error("Invalid production FLAGSHIP_ACCOUNT_ID");
  const flagshipAppId = required("FLAGSHIP_APP_ID");
  const stagingFlagshipAppId = required("CFLAG_STAGING_FLAGSHIP_APP_ID");
  if ([localFlagshipAppId, stagingFlagshipAppId].some(id => id.toLowerCase() === flagshipAppId.toLowerCase())) throw new Error("Production Flagship app must be distinct from local and staging");
  const issuer = required("ACCESS_ISSUER");
  let issuerUrl: URL;
  try { issuerUrl = new URL(issuer); } catch { throw new Error("Invalid production ACCESS_ISSUER"); }
  if (issuerUrl.protocol !== "https:" || issuerUrl.origin !== issuer || issuerUrl.username || issuerUrl.password || issuerUrl.pathname !== "/" || issuerUrl.search || issuerUrl.hash) throw new Error("Production ACCESS_ISSUER must be an HTTPS origin");
  const audience = required("ACCESS_AUDIENCE");
  const stagingAudience = required("CFLAG_STAGING_ACCESS_AUDIENCE");
  if (audience === stagingAudience) throw new Error("Production Access audience must be distinct from staging");
  const appAudience = required("CFLAG_APP_ACCESS_AUDIENCE");
  const stagingAppAudience = required("CFLAG_STAGING_APP_ACCESS_AUDIENCE");
  if ([audience, stagingAudience, stagingAppAudience].includes(appAudience)) throw new Error("Production app Access audience must be distinct from API and staging audiences");
  if (audience === stagingAppAudience || stagingAudience === stagingAppAudience) throw new Error("API and app Access audiences must be distinct across production and staging");
  const bootstrap = required("CFLAG_AUTHORITY_BOOTSTRAP");
  if (bootstrap.startsWith("service:")) throw new Error("Production authority bootstrap must be a human subject");
  for (const key of ["CFLAG_TEST_JWKS", "FLAGSHIP_TEST_ORIGIN", "CFLAG_BENCHMARK_RUN_ID", "CFLAG_BENCHMARK_AUDIENCE", "CFLAG_BENCHMARK_ACTOR"]) {
    if (env[key]) throw new Error(`Production cannot enable ${key}`);
  }
  for (const key of ["CFLAG_TEST_FAULTS", "CFLAG_POC_FIXTURES", "CFLAG_LOCAL_ADMIN", "CFLAG_RETENTION_ENABLED"]) {
    if (env[key] && env[key] !== "0") throw new Error(`Production cannot enable ${key}`);
  }
  let producers: unknown;
  try { producers = JSON.parse(required("CFLAG_PRODUCERS")); } catch { throw new Error("Production requires a JSON producer list"); }
  if (!Array.isArray(producers) || !producers.includes("cflag-fixture") || producers.some(p => typeof p !== "string" || !p || ["cflag-benchmark", "fixture-second", "unconfigured"].includes(p))) throw new Error("Invalid production producer list");
  for (const key of ["CFLAG_PRODUCTION_SCHEDULER_ENABLED", "CFLAG_PRODUCTION_INGRESS_ENABLED"]) {
    if (env[key] && !["0", "1"].includes(env[key]!)) throw new Error(`Invalid production setting: ${key}`);
    // Recovery and rollout qualification are not implemented for this candidate.
    // Enabling either trigger requires a reviewed code change after those gates pass.
    if (env[key] === "1") throw new Error(`Production release gate holds ${key}`);
  }
  if (env.CFLAG_MANAGED_RUN) {
    let run: { project?: unknown; environment?: unknown };
    try { run = JSON.parse(env.CFLAG_MANAGED_RUN); } catch { throw new Error("Invalid production managed run"); }
    if (!run || run.project !== project || run.environment !== "production") throw new Error("Production managed run scope does not match");
  }
  return { apiWorker, reportWorker, appWorker, apiHost, appHost, flagshipAppId, appAudience, ingressEnabled: env.CFLAG_PRODUCTION_INGRESS_ENABLED === "1" };
}
