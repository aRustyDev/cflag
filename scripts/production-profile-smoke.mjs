import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// Synthetic inputs only. Importing configuration does not create Cloudflare resources.
const base = {
  PATH: process.env.PATH,
  CFLAG_ENVIRONMENT: "production",
  CFLAG_PROJECT: "example",
  CFLAG_PRODUCTION_API_WORKER: "example-prod-api",
  CFLAG_PRODUCTION_REPORT_WORKER: "example-prod-report",
  CFLAG_PRODUCTION_APP_WORKER: "example-prod-app",
  CFLAG_PRODUCTION_API_HOST: "api.example.test",
  CFLAG_PRODUCTION_APP_HOST: "app.example.test",
  FLAGSHIP_ACCOUNT_ID: "a".repeat(32),
  FLAGSHIP_APP_ID: "prod-flagship",
  CFLAG_STAGING_FLAGSHIP_APP_ID: "stage-flagship",
  ACCESS_ISSUER: "https://team.cloudflareaccess.com",
  ACCESS_AUDIENCE: "example-audience",
  CFLAG_STAGING_ACCESS_AUDIENCE: "staging-example-audience",
  CFLAG_APP_ACCESS_AUDIENCE: "app-example-audience",
  CFLAG_STAGING_APP_ACCESS_AUDIENCE: "staging-app-example-audience",
  CFLAG_AUTHORITY_BOOTSTRAP: "human-subject",
  CFLAG_PRODUCERS: JSON.stringify(["cflag-fixture"]),
};
const inspect = `import config, { apiWorker, reportWorker } from './cloudflare.config.ts';
console.log(JSON.stringify({api: apiWorker, report: reportWorker, app: config.worker}));`;
function load(overrides = {}) {
  const env = { ...base, ...overrides };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return spawnSync(process.execPath, ["--input-type=module", "-e", inspect], { env, encoding: "utf8" });
}
function rejected(overrides, pattern) {
  const result = load(overrides);
  assert.notEqual(result.status, 0, JSON.stringify(overrides));
  assert.match(result.stderr, pattern);
}

for (const key of ["CFLAG_PROJECT", "CFLAG_PRODUCTION_API_WORKER", "CFLAG_PRODUCTION_REPORT_WORKER", "CFLAG_PRODUCTION_APP_WORKER", "CFLAG_PRODUCTION_API_HOST", "CFLAG_PRODUCTION_APP_HOST", "FLAGSHIP_ACCOUNT_ID", "FLAGSHIP_APP_ID", "CFLAG_STAGING_FLAGSHIP_APP_ID", "ACCESS_ISSUER", "ACCESS_AUDIENCE", "CFLAG_STAGING_ACCESS_AUDIENCE", "CFLAG_APP_ACCESS_AUDIENCE", "CFLAG_STAGING_APP_ACCESS_AUDIENCE", "CFLAG_AUTHORITY_BOOTSTRAP", "CFLAG_PRODUCERS"]) {
  rejected({ [key]: undefined }, /Production requires|Production requires a JSON producer list/);
}
for (const alias of ["prod", "Production", "production ", "prod-east"]) rejected({ CFLAG_ENVIRONMENT: alias }, /explicit production environment/);
rejected({ CFLAG_PRODUCTION_API_WORKER: "cflag-staging-api" }, /overlaps local or staging/);
rejected({ CFLAG_PRODUCTION_APP_WORKER: base.CFLAG_PRODUCTION_API_WORKER }, /Workers must be distinct/);
rejected({ CFLAG_PRODUCTION_API_HOST: "cflag-stage-api.sow.foo" }, /overlaps staging/);
rejected({ CFLAG_PRODUCTION_APP_HOST: base.CFLAG_PRODUCTION_API_HOST }, /hostnames must be distinct/);
rejected({ CFLAG_PRODUCTION_APP_HOST: "https://app.example.test/path" }, /Invalid production hostname/);
rejected({ FLAGSHIP_APP_ID: base.CFLAG_STAGING_FLAGSHIP_APP_ID }, /distinct from local and staging/);
rejected({ FLAGSHIP_APP_ID: "0000000000000000000000000000cf10" }, /distinct from local and staging/);
rejected({ ACCESS_ISSUER: "http://team.cloudflareaccess.com" }, /HTTPS origin/);
rejected({ ACCESS_AUDIENCE: base.CFLAG_STAGING_ACCESS_AUDIENCE }, /Access audience must be distinct/);
for (const audience of [base.ACCESS_AUDIENCE, base.CFLAG_STAGING_ACCESS_AUDIENCE, base.CFLAG_STAGING_APP_ACCESS_AUDIENCE]) rejected({ CFLAG_APP_ACCESS_AUDIENCE: audience }, /app Access audience must be distinct/);
for (const audience of [base.ACCESS_AUDIENCE, base.CFLAG_STAGING_ACCESS_AUDIENCE]) rejected({ CFLAG_STAGING_APP_ACCESS_AUDIENCE: audience }, /API and app Access audiences must be distinct/);
rejected({ CFLAG_APP_ACCESS_TEST_GATE: "1", CFLAG_TEST_FAULTS: "1" }, /App Access test gate requires local test faults/);
rejected({ CFLAG_ENVIRONMENT: "staging", FLAGSHIP_APP_ID: base.CFLAG_STAGING_FLAGSHIP_APP_ID, CFLAG_APP_ACCESS_TEST_GATE: "1", CFLAG_TEST_FAULTS: "1" }, /App Access test gate requires local test faults/);
rejected({ CFLAG_ENVIRONMENT: "local", CFLAG_APP_ACCESS_TEST_GATE: "1" }, /App Access test gate requires local test faults/);
rejected({ CFLAG_AUTHORITY_BOOTSTRAP: "service:machine" }, /human subject/);
for (const key of ["CFLAG_TEST_FAULTS", "CFLAG_POC_FIXTURES", "CFLAG_LOCAL_ADMIN", "CFLAG_RETENTION_ENABLED"]) rejected({ [key]: "1" }, /Production cannot enable/);
for (const key of ["CFLAG_TEST_JWKS", "FLAGSHIP_TEST_ORIGIN", "CFLAG_BENCHMARK_RUN_ID", "CFLAG_BENCHMARK_AUDIENCE", "CFLAG_BENCHMARK_ACTOR"]) rejected({ [key]: "test" }, /Production cannot enable/);
rejected({ CFLAG_PRODUCERS: JSON.stringify(["fixture-second"]) }, /Invalid production producer list/);
rejected({ CFLAG_MANAGED_RUN: JSON.stringify({ project: "example", environment: "staging" }) }, /managed run scope/);
rejected({ CFLAG_PRODUCTION_SCHEDULER_ENABLED: "yes" }, /Invalid production setting/);
rejected({ CFLAG_PRODUCTION_INGRESS_ENABLED: "yes" }, /Invalid production setting/);
rejected({ CFLAG_RECOVERY_TEST_GATE: "1", CFLAG_TEST_FAULTS: "1" }, /Recovery test gate requires local test faults/);
rejected({ CFLAG_ENVIRONMENT: "staging", FLAGSHIP_APP_ID: base.CFLAG_STAGING_FLAGSHIP_APP_ID, CFLAG_RECOVERY_TEST_GATE: "1", CFLAG_TEST_FAULTS: "1" }, /Recovery test gate requires local test faults/);
rejected({ CFLAG_ENVIRONMENT: "local", CFLAG_RECOVERY_TEST_GATE: "1" }, /Recovery test gate requires local test faults/);
rejected({ CFLAG_ENVIRONMENT: "local", CFLAG_RECOVERY_TEST_GATE: "yes", CFLAG_TEST_FAULTS: "1" }, /Recovery test gate requires local test faults/);

const good = load();
assert.equal(good.status, 0, good.stderr);
const { api, report, app } = JSON.parse(good.stdout);
assert.deepEqual([api.name, report.name, app.name], [base.CFLAG_PRODUCTION_API_WORKER, base.CFLAG_PRODUCTION_REPORT_WORKER, base.CFLAG_PRODUCTION_APP_WORKER]);
assert.equal(api.domains, undefined);
assert.equal(api.env.RECOVERY_GATE, undefined);
assert.equal(app.env.RECOVERY_GATE, undefined);
assert.equal(report.env.RECOVERY_GATE, undefined);
assert.equal(app.env.CFLAG_RECOVERY_REPORT, undefined);
assert.equal(app.domains, undefined);
assert.equal(api.env.CATALOG.worker, api.name);
assert.equal(api.env.FACTS.worker, api.name);
assert.equal(report.env.CATALOG.worker, api.name);
assert.equal(app.env.FIXTURE_OPERATIONS.worker, app.name);
assert.equal(app.env.CFLAG_CAPTURE.worker, api.name);
assert.deepEqual(Object.keys(app.env).filter(key => app.env[key].type === "worker"), ["CFLAG_CAPTURE"]);
assert.equal(app.env.FLAGS.id, base.FLAGSHIP_APP_ID);
assert.equal(api.env.FLAGSHIP_API_TOKEN.type, "secret");
assert.equal(app.env.CFLAG_SUBJECT_SECRET.type, "secret");
assert.equal(api.env.CFLAG_AUTHORITY_ENABLED.value, true);
assert.equal(app.env.CFLAG_MANAGED_RUN.value, null);
assert.equal(app.env.CFLAG_ENVIRONMENT.value, "production");
assert.equal(app.env.CFLAG_APP_ACCESS_ISSUER.value, base.ACCESS_ISSUER);
assert.equal(app.env.CFLAG_APP_ACCESS_AUDIENCE.value, base.CFLAG_APP_ACCESS_AUDIENCE);
assert.equal(app.env.CFLAG_APP_ACCESS_TEST_GATE, undefined);
assert.equal(app.env.CFLAG_APP_ACCESS_TEST_JWKS, undefined);
assert.deepEqual(report.triggers, []);
for (const worker of [api, report, app]) {
  assert.equal(worker.workersDev, false);
  assert.equal(worker.previewUrls, false);
  assert.equal(worker.observability.enabled, true);
  assert.equal(worker.observability.traces.enabled, true);
}
const scheduled = load({ CFLAG_PRODUCTION_SCHEDULER_ENABLED: "1" });
assert.equal(scheduled.status, 0, scheduled.stderr);
assert.equal(JSON.parse(scheduled.stdout).report.triggers.length, 1);
const routed = load({ CFLAG_PRODUCTION_INGRESS_ENABLED: "1" });
assert.equal(routed.status, 0, routed.stderr);
assert.deepEqual(JSON.parse(routed.stdout).api.domains, [base.CFLAG_PRODUCTION_API_HOST]);
assert.deepEqual(JSON.parse(routed.stdout).app.domains, [base.CFLAG_PRODUCTION_APP_HOST]);
const staging = load({ CFLAG_ENVIRONMENT: "staging", FLAGSHIP_APP_ID: base.CFLAG_STAGING_FLAGSHIP_APP_ID });
assert.equal(staging.status, 0, staging.stderr);
const stageConfig = JSON.parse(staging.stdout);
assert.equal(stageConfig.api.env.RECOVERY_GATE, undefined);
assert.equal(stageConfig.report.env.RECOVERY_GATE, undefined);
assert.equal(stageConfig.app.env.CFLAG_RECOVERY_REPORT, undefined);
assert.deepEqual([stageConfig.api.name, stageConfig.report.name, stageConfig.app.name], ["cflag-staging-api", "cflag-staging-report", "cflag-staging-fixture"]);
assert.equal(stageConfig.report.triggers.length, 1);
for (const binding of ["CFLAG_ADMIN", "CFLAG_CAPTURE_SECOND", "CFLAG_CAPTURE_UNAUTHORIZED"]) assert.equal(stageConfig.app.env[binding].type, "worker");
const local = load({ CFLAG_ENVIRONMENT: "local", FLAGSHIP_APP_ID: undefined });
assert.equal(local.status, 0, local.stderr);
assert.deepEqual([JSON.parse(local.stdout).api.name, JSON.parse(local.stdout).app.name], ["cflag-api", "cflag-fixture"]);
console.log("PASS explicit production inputs and route-free, schedule-free build defaults");
