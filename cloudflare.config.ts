import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import { localFlagshipAppId } from "./local-settings.ts";

const compatibilityDate = "2026-11-30";
const flagshipAppId = process.env.FLAGSHIP_APP_ID ?? localFlagshipAppId;
const project = process.env.CFLAG_PROJECT ?? "cflag";
const environment = process.env.CFLAG_ENVIRONMENT ?? "local";
if ([project, environment].some(value => !value || value.includes("/"))) {
  throw new Error("CFLAG_PROJECT and CFLAG_ENVIRONMENT must be nonempty and cannot contain '/'");
}
const catalog = bindings.durableObject({ worker: "cflag-api", exportName: "ExperimentCatalog" });
const fixtureOperations = bindings.durableObject({ worker: "cflag-fixture", exportName: "FixtureOperations" });
const facts = bindings.durableObject({ worker: "cflag-api", exportName: "ExperimentFacts" });

export const apiWorker = defineWorker({
  name: "cflag-api",
  entrypoint: "./workers/api/index.ts",
  compatibilityDate,
  workersDev: false,
  previewUrls: false,
  exports: {
    ExperimentCatalog: exports.durableObject<undefined>({ storage: "sqlite" }),
    ExperimentFacts: exports.durableObject<undefined>({ storage: "sqlite" }),
    Capture: exports.worker(),
  },
  env: {
    CATALOG: catalog,
    FACTS: facts,
    CFLAG_PROJECT: bindings.text(project),
    CFLAG_ENVIRONMENT: bindings.text(environment),
    FLAGSHIP_ACCOUNT_ID: bindings.text(process.env.FLAGSHIP_ACCOUNT_ID ?? ""),
    FLAGSHIP_APP_ID: bindings.text(flagshipAppId),
    FLAGSHIP_API_TOKEN: bindings.secret(),
    FLAGSHIP_TEST_ORIGIN: bindings.text(process.env.FLAGSHIP_TEST_ORIGIN ?? ""),
    ACCESS_ISSUER: bindings.text(process.env.ACCESS_ISSUER ?? ""),
    ACCESS_AUDIENCE: bindings.text(process.env.ACCESS_AUDIENCE ?? ""),
    CFLAG_TEST_JWKS: bindings.json(process.env.CFLAG_TEST_JWKS ? JSON.parse(process.env.CFLAG_TEST_JWKS) : null),
    CFLAG_POC_FIXTURES: bindings.json(process.env.CFLAG_POC_FIXTURES === "1"),
    CFLAG_ADMIN_ACTORS: bindings.json(process.env.CFLAG_ADMIN_ACTORS ? JSON.parse(process.env.CFLAG_ADMIN_ACTORS) : []),
    CFLAG_PRODUCERS: bindings.json(process.env.CFLAG_PRODUCERS ? JSON.parse(process.env.CFLAG_PRODUCERS) : ["cflag-fixture"]),
    CFLAG_TEST_FAULTS: bindings.json(process.env.CFLAG_TEST_FAULTS === "1"),
    REPORT_RUNNER: bindings.worker({ worker: "cflag-report", exportName: "ReportRunner" }),
  },
});

export const reportWorker = defineWorker({
  name: "cflag-report",
  triggers: [triggers.scheduled({ schedule: "*/15 * * * *" })],
  entrypoint: "./workers/report/index.ts",
  compatibilityDate,
  workersDev: false,
  previewUrls: false,
  exports: { ReportRunner: exports.worker() },
  env: {
    CATALOG: catalog, FACTS: facts,
    CFLAG_PROJECT: bindings.text(project),
    CFLAG_ENVIRONMENT: bindings.text(environment),
    CFLAG_TEST_FAULTS: bindings.json(process.env.CFLAG_TEST_FAULTS === "1"),
    CFLAG_POC_FIXTURES: bindings.json(process.env.CFLAG_POC_FIXTURES === "1"),
  },
});

export default defineConfig({
  worker: {
    name: "cflag-fixture",
    entrypoint: "./workers/fixture/index.ts",
    compatibilityDate,
    exports: { FixtureOperations: exports.durableObject<undefined>({ storage: "sqlite" }) },
    workersDev: false,
    previewUrls: false,
    env: {
      CFLAG_TEST_FAULTS: bindings.json(process.env.CFLAG_TEST_FAULTS === "1"),
      CFLAG_MANAGED_RUN: bindings.json(process.env.CFLAG_MANAGED_RUN ? JSON.parse(process.env.CFLAG_MANAGED_RUN) : null),
      CFLAG_SUBJECT_SECRET: process.env.CFLAG_TEST_FAULTS === "1" ? bindings.text(process.env.CFLAG_SUBJECT_SECRET ?? "cflag-local-fixture-key") : bindings.secret(),
      FIXTURE_OPERATIONS: fixtureOperations,
      FLAGS: bindings.flagship({ id: flagshipAppId }),
      CFLAG_LOCAL_ADMIN: bindings.json(process.env.CFLAG_LOCAL_ADMIN === "1"),
      CFLAG_ADMIN: bindings.worker({ worker: "cflag-api" }),
      CFLAG_CAPTURE_SECOND: bindings.worker({ worker: "cflag-api", exportName: "Capture", props: { producerId: "fixture-second" } }),
      CFLAG_CAPTURE_UNAUTHORIZED: bindings.worker({ worker: "cflag-api", exportName: "Capture", props: { producerId: "unconfigured" } }),
      CFLAG_CAPTURE: bindings.worker({ worker: "cflag-api", exportName: "Capture", props: { producerId: "cflag-fixture" } }),
    },
  },
});
