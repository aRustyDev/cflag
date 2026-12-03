import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import { localFlagshipAppId } from "./local-settings.ts";
import { productionProfile } from "./production-profile.ts";

const compatibilityDate = "2026-11-30";
const project = process.env.CFLAG_PROJECT ?? "cflag";
const environment = process.env.CFLAG_ENVIRONMENT ?? "local";
const captureLagMs = Number(process.env.CFLAG_CAPTURE_LAG_MS ?? 1000);
const reportLagMs = Number(process.env.CFLAG_REPORT_LAG_MS ?? 60000);
if (!Number.isSafeInteger(captureLagMs) || captureLagMs < 1 || !Number.isSafeInteger(reportLagMs) || reportLagMs < 1) {
  throw new Error("Diagnostic lag thresholds must be positive integer milliseconds");
}
const recoveryTestGate = process.env.CFLAG_RECOVERY_TEST_GATE ?? "0";
const appAccessTestGate = process.env.CFLAG_APP_ACCESS_TEST_GATE ?? "0";
if (!["0", "1"].includes(appAccessTestGate) || (appAccessTestGate === "1" && (environment !== "local" || process.env.CFLAG_TEST_FAULTS !== "1"))) {
  throw new Error("App Access test gate requires local test faults and cannot be used in hosted environments");
}
if (!["0", "1"].includes(recoveryTestGate) || (recoveryTestGate === "1" && (environment !== "local" || process.env.CFLAG_TEST_FAULTS !== "1"))) {
  throw new Error("Recovery test gate requires local test faults and cannot be used in hosted environments");
}
if (/^(prod|production)(?:[-_].*)?$/i.test(environment.trim()) && environment !== "production") throw new Error("Use the explicit production environment");
const production = environment === "production" ? productionProfile(process.env) : null;
const staging = environment === "staging";
const flagshipAppId = production?.flagshipAppId ?? process.env.FLAGSHIP_APP_ID ?? (staging ? "" : localFlagshipAppId);
if (staging && (!flagshipAppId || flagshipAppId === localFlagshipAppId)) {
  throw new Error("Staging requires a distinct hosted FLAGSHIP_APP_ID");
}
if (staging && (process.env.CFLAG_TEST_FAULTS === "1" || process.env.CFLAG_POC_FIXTURES === "1" || process.env.FLAGSHIP_TEST_ORIGIN || process.env.CFLAG_LOCAL_ADMIN === "1")) {
  throw new Error("Staging cannot enable local fixtures or test endpoints");
}
const benchmarkRunId = staging ? process.env.CFLAG_BENCHMARK_RUN_ID ?? "" : "";
const apiName = production?.apiWorker ?? (staging ? "cflag-staging-api" : "cflag-api");
const reportName = production?.reportWorker ?? (staging ? "cflag-staging-report" : "cflag-report");
const fixtureName = production?.appWorker ?? (staging ? "cflag-staging-fixture" : "cflag-fixture");
if ([project, environment].some(value => !value || value.includes("/"))) {
  throw new Error("CFLAG_PROJECT and CFLAG_ENVIRONMENT must be nonempty and cannot contain '/'");
}
const catalog = bindings.durableObject({ worker: apiName, exportName: "ExperimentCatalog" });
const fixtureOperations = bindings.durableObject({ worker: fixtureName, exportName: "FixtureOperations" });
const facts = bindings.durableObject({ worker: apiName, exportName: "ExperimentFacts" });
const recoveryGate = bindings.durableObject({ worker: "cflag-recovery-test", exportName: "RecoveryAdmission" });

export const recoveryWorker = recoveryTestGate === "1" ? defineWorker({
  name: "cflag-recovery-test",
  entrypoint: "./workers/recovery/index.ts",
  compatibilityDate,
  workersDev: false,
  previewUrls: false,
  exports: { RecoveryAdmission: exports.durableObject<undefined>({ storage: "sqlite" }) },
  env: { CFLAG_RECOVERY_TEST_CONTROLS: bindings.json(true), CFLAG_PROJECT: bindings.text(project), CFLAG_ENVIRONMENT: bindings.text(environment), CATALOG: catalog, FACTS: facts, FIXTURE_OPERATIONS: fixtureOperations },
}) : null;

export const apiWorker = defineWorker({
  name: apiName,
  entrypoint: "./workers/api/index.ts",
  compatibilityDate,
  workersDev: false,
  previewUrls: false,
  ...(production ? { ...(production.ingressEnabled ? { domains: [production.apiHost] } : {}), observability: { enabled: true, traces: { enabled: true } } } : staging ? { domains: ["cflag-stage-api.sow.foo"], observability: { enabled: true, traces: { enabled: true } } } : {}),
  exports: {
    ExperimentCatalog: exports.durableObject<undefined>({ storage: "sqlite" }),
    ExperimentFacts: exports.durableObject<undefined>({ storage: "sqlite" }),
    Capture: exports.worker(),
  },
  env: {
    CATALOG: catalog,
    FACTS: facts,
    FIXTURE_OPERATIONS: fixtureOperations,
    CFLAG_PROJECT: bindings.text(project),
    CFLAG_ENVIRONMENT: bindings.text(environment),
    CFLAG_CAPTURE_LAG_MS: bindings.json(captureLagMs),
    ...(production ? { CFLAG_PRODUCTION_RELEASE_HOLD: bindings.json(true) } : {}),
    FLAGSHIP_ACCOUNT_ID: bindings.text(process.env.FLAGSHIP_ACCOUNT_ID ?? ""),
    FLAGSHIP_APP_ID: bindings.text(flagshipAppId),
    FLAGSHIP_API_TOKEN: bindings.secret(),
    FLAGSHIP_TEST_ORIGIN: bindings.text(process.env.FLAGSHIP_TEST_ORIGIN ?? ""),
    ACCESS_ISSUER: bindings.text(process.env.ACCESS_ISSUER ?? ""),
    ACCESS_AUDIENCE: bindings.text(process.env.ACCESS_AUDIENCE ?? ""),
    CFLAG_TEST_JWKS: bindings.json(process.env.CFLAG_TEST_JWKS ? JSON.parse(process.env.CFLAG_TEST_JWKS) : null),
    CFLAG_POC_FIXTURES: bindings.json(process.env.CFLAG_POC_FIXTURES === "1"),
    CFLAG_BENCHMARK_RUN_ID: bindings.text(benchmarkRunId),
    CFLAG_AUTHORITY_BOOTSTRAP: bindings.text(process.env.CFLAG_AUTHORITY_BOOTSTRAP ?? ""),
    CFLAG_AUTHORITY_ENABLED: bindings.json(environment !== "local" || process.env.CFLAG_AUTHORITY_ENABLED === "1"),
    CFLAG_ADMIN_ACTORS: bindings.json(process.env.CFLAG_ADMIN_ACTORS ? JSON.parse(process.env.CFLAG_ADMIN_ACTORS) : []),
    CFLAG_PRODUCERS: bindings.json(process.env.CFLAG_PRODUCERS ? JSON.parse(process.env.CFLAG_PRODUCERS) : ["cflag-fixture"]),
    CFLAG_TEST_FAULTS: bindings.json(process.env.CFLAG_TEST_FAULTS === "1"),
    CFLAG_RETENTION_ENABLED: bindings.json(process.env.CFLAG_RETENTION_ENABLED === "1"),
    ...(recoveryWorker ? { CFLAG_RECOVERY_TEST_GATE: bindings.json(true), RECOVERY_GATE: recoveryGate } : {}),
    REPORT_RUNNER: bindings.worker({ worker: reportName, exportName: "ReportRunner" }),
  },
});

export const reportWorker = defineWorker({
  name: reportName,
  ...(production || staging ? { observability: { enabled: true, traces: { enabled: true } } } : {}),
  triggers: production && process.env.CFLAG_PRODUCTION_SCHEDULER_ENABLED !== "1" ? [] : [triggers.scheduled({ schedule: "*/15 * * * *" })],
  entrypoint: "./workers/report/index.ts",
  compatibilityDate,
  workersDev: false,
  previewUrls: false,
  exports: { ReportRunner: exports.worker() },
  env: {
    CATALOG: catalog, FACTS: facts,
    CFLAG_PROJECT: bindings.text(project),
    CFLAG_ENVIRONMENT: bindings.text(environment),
    CFLAG_REPORT_LAG_MS: bindings.json(reportLagMs),
    ...(production ? { CFLAG_PRODUCTION_RELEASE_HOLD: bindings.json(true) } : {}),
    CFLAG_TEST_FAULTS: bindings.json(process.env.CFLAG_TEST_FAULTS === "1"),
    CFLAG_POC_FIXTURES: bindings.json(process.env.CFLAG_POC_FIXTURES === "1"),
    ...(recoveryWorker ? { CFLAG_RECOVERY_TEST_GATE: bindings.json(true), RECOVERY_GATE: recoveryGate } : {}),
  },
});

export default defineConfig({
  worker: {
    name: fixtureName,
    ...(production ? { ...(production.ingressEnabled ? { domains: [production.appHost] } : {}), observability: { enabled: true, traces: { enabled: true } } } : staging ? { domains: ["cflag-stage-app.sow.foo"], observability: { enabled: true, traces: { enabled: true } } } : {}),
    entrypoint: "./workers/fixture/index.ts",
    compatibilityDate,
    exports: { FixtureOperations: exports.durableObject<undefined>({ storage: "sqlite" }) },
    workersDev: false,
    previewUrls: false,
    env: {
      CFLAG_TEST_FAULTS: bindings.json(process.env.CFLAG_TEST_FAULTS === "1"),
      CFLAG_CAPTURE_LAG_MS: bindings.json(captureLagMs),
      CFLAG_ENVIRONMENT: bindings.text(environment),
      ...(production ? { CFLAG_PRODUCTION_RELEASE_HOLD: bindings.json(true) } : {}),
      ...(production || appAccessTestGate === "1" ? { CFLAG_APP_ACCESS_ISSUER: bindings.text(process.env.ACCESS_ISSUER ?? ""), CFLAG_APP_ACCESS_AUDIENCE: bindings.text(production?.appAudience ?? process.env.CFLAG_APP_ACCESS_AUDIENCE ?? "") } : {}),
      ...(appAccessTestGate === "1" ? { CFLAG_APP_ACCESS_TEST_GATE: bindings.json(true), CFLAG_APP_ACCESS_TEST_JWKS: bindings.json(process.env.CFLAG_TEST_JWKS ? JSON.parse(process.env.CFLAG_TEST_JWKS) : null) } : {}),
      ...(recoveryWorker ? { CFLAG_RECOVERY_TEST_GATE: bindings.json(true), RECOVERY_GATE: recoveryGate, CFLAG_PROJECT: bindings.text(project), CFLAG_RECOVERY_REPORT: bindings.worker({ worker: reportName, exportName: "ReportRunner" }) } : {}),
      CFLAG_BENCHMARK_RUN_ID: bindings.text(benchmarkRunId),
      CFLAG_BENCHMARK_ISSUER: bindings.text(staging ? process.env.ACCESS_ISSUER ?? "" : ""),
      CFLAG_BENCHMARK_AUDIENCE: bindings.text(staging ? process.env.CFLAG_BENCHMARK_AUDIENCE ?? "" : ""),
      CFLAG_BENCHMARK_ACTOR: bindings.text(staging ? process.env.CFLAG_BENCHMARK_ACTOR ?? "" : ""),
      ...(benchmarkRunId ? { CFLAG_BENCHMARK: bindings.worker({ worker: apiName, exportName: "Capture", props: { producerId: "cflag-benchmark" } }) } : {}),
      CFLAG_MANAGED_RUN: bindings.json(process.env.CFLAG_MANAGED_RUN ? JSON.parse(process.env.CFLAG_MANAGED_RUN) : null),
      CFLAG_SUBJECT_SECRET: process.env.CFLAG_TEST_FAULTS === "1" ? bindings.text(process.env.CFLAG_SUBJECT_SECRET ?? "cflag-local-fixture-key") : bindings.secret(),
      FIXTURE_OPERATIONS: fixtureOperations,
      FLAGS: bindings.flagship({ id: flagshipAppId }),
      CFLAG_POC_FIXTURES: bindings.json(process.env.CFLAG_POC_FIXTURES === "1"),
      CFLAG_LOCAL_ADMIN: bindings.json(process.env.CFLAG_LOCAL_ADMIN === "1"),
      ...(!production ? {
        CFLAG_ADMIN: bindings.worker({ worker: apiName }),
        CFLAG_CAPTURE_SECOND: bindings.worker({ worker: apiName, exportName: "Capture", props: { producerId: "fixture-second" } }),
        CFLAG_CAPTURE_UNAUTHORIZED: bindings.worker({ worker: apiName, exportName: "Capture", props: { producerId: "unconfigured" } }),
      } : {}),
      CFLAG_CAPTURE: bindings.worker({ worker: apiName, exportName: "Capture", props: { producerId: "cflag-fixture" } }),
    },
  },
});
