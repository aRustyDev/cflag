import { bindings, defineConfig, defineWorker, exports } from "cf/config";

// Every resource name is derived from a fresh rehearsal-only suffix. This
// fixture must never point at staging, production, or an existing namespace.
const name = process.env.CFLAG_APP_HOLD_WORKER_NAME ?? "";
if (!/^cflag-recovery-apphold-[a-f0-9]{12}$/.test(name)) throw new Error("A unique synthetic app-hold Worker name is required");
const api = `${name}-api`, app = `${name}-app`, report = `${name}-report`;
const gate = bindings.durableObject({ worker: name, exportName: "SyntheticAdmission" });
const catalog = bindings.durableObject({ worker: api, exportName: "ExperimentCatalog" });
const facts = bindings.durableObject({ worker: api, exportName: "ExperimentFacts" });
const fixture = bindings.durableObject({ worker: app, exportName: "FixtureOperations" });
const settings = { CFLAG_PROJECT: bindings.text("synthetic"), CFLAG_ENVIRONMENT: bindings.text("local"), CFLAG_TEST_FAULTS: bindings.json(true), CFLAG_RECOVERY_TEST_GATE: bindings.json(true), RECOVERY_GATE: gate };
const base = { compatibilityDate: "2026-11-30", workersDev: false, previewUrls: false } as const;

export const apiWorker = defineWorker({ ...base, name: api, entrypoint: "../../workers/api/index.ts",
  exports: { ExperimentCatalog: exports.durableObject<undefined>({ storage: "sqlite" }), ExperimentFacts: exports.durableObject<undefined>({ storage: "sqlite" }), Capture: exports.worker() },
  env: { ...settings, CATALOG: catalog, FACTS: facts, CFLAG_AUTHORITY_ENABLED: bindings.json(false), CFLAG_AUTHORITY_BOOTSTRAP: bindings.text(""), CFLAG_POC_FIXTURES: bindings.json(false), CFLAG_PRODUCERS: bindings.json(["synthetic-producer"]), CFLAG_BENCHMARK_RUN_ID: bindings.text(""), FLAGSHIP_ACCOUNT_ID: bindings.text(""), FLAGSHIP_APP_ID: bindings.text(""), FLAGSHIP_API_TOKEN: bindings.text(""), FLAGSHIP_TEST_ORIGIN: bindings.text(""), ACCESS_ISSUER: bindings.text(""), ACCESS_AUDIENCE: bindings.text(""), CFLAG_TEST_JWKS: bindings.json(null), CFLAG_ADMIN_ACTORS: bindings.json([]), REPORT_RUNNER: bindings.worker({ worker: report, exportName: "ReportRunner" }) },
});
export const reportWorker = defineWorker({ ...base, name: report, entrypoint: "../../workers/report/index.ts", exports: { ReportRunner: exports.worker() },
  env: { ...settings, CATALOG: catalog, FACTS: facts, CFLAG_POC_FIXTURES: bindings.json(false) },
});
export const appWorker = defineWorker({ ...base, name: app, entrypoint: "../../workers/fixture/index.ts", exports: { FixtureOperations: exports.durableObject<undefined>({ storage: "sqlite" }) },
  env: { ...settings, FIXTURE_OPERATIONS: fixture, CFLAG_CAPTURE: bindings.worker({ worker: api, exportName: "Capture", props: { producerId: "synthetic-producer" } }), CFLAG_POC_FIXTURES: bindings.json(false), CFLAG_MANAGED_RUN: bindings.json(null), CFLAG_SUBJECT_SECRET: bindings.text("synthetic-only"), CFLAG_LOCAL_ADMIN: bindings.json(false), CFLAG_BENCHMARK_RUN_ID: bindings.text(""), CFLAG_BENCHMARK_ISSUER: bindings.text(""), CFLAG_BENCHMARK_AUDIENCE: bindings.text(""), CFLAG_BENCHMARK_ACTOR: bindings.text("") },
});
export default defineConfig({ worker: { ...base, name, entrypoint: "./worker.ts", exports: { SyntheticAdmission: exports.durableObject<undefined>({ storage: "sqlite" }) },
  env: { CFLAG_RECOVERY_TEST_CONTROLS: bindings.json(true), GATE: gate, API: bindings.worker({ worker: api }), APP: bindings.worker({ worker: app }), CAPTURE: bindings.worker({ worker: api, exportName: "Capture", props: { producerId: "synthetic-producer" } }), REPORT: bindings.worker({ worker: report, exportName: "ReportRunner" }), REHEARSAL_NAME: bindings.text(name) },
} });
