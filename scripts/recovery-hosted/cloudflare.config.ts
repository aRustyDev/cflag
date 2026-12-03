import { bindings, defineConfig, exports } from "cf/config";

const name = process.env.CFLAG_RECOVERY_WORKER_NAME ?? "";
if (!/^cflag-recovery-rehearsal-[a-f0-9]{12}$/.test(name)) {
  throw new Error("A unique cflag-recovery-rehearsal worker name is required");
}

const bucket = process.env.CFLAG_RECOVERY_EVIDENCE_BUCKET ?? "";
if (bucket !== `cflag-recovery-evidence-${name.slice(-12)}`) {
  throw new Error("The evidence bucket must match the isolated rehearsal name");
}

export default defineConfig({
  worker: {
    name,
    entrypoint: "./worker.ts",
    compatibilityDate: "2026-11-30",
    workersDev: false,
    previewUrls: false,
    exports: {
      RecoveryCatalog: exports.durableObject<undefined>({ storage: "sqlite" }),
      RecoveryFacts: exports.durableObject<undefined>({ storage: "sqlite" }),
      RecoveryBarrier: exports.durableObject<undefined>({ storage: "sqlite" }),
    },
    env: {
      CATALOG: bindings.durableObject({ worker: name, exportName: "RecoveryCatalog" }),
      FACTS: bindings.durableObject({ worker: name, exportName: "RecoveryFacts" }),
      GATE: bindings.durableObject({ worker: name, exportName: "RecoveryBarrier" }),
      EVIDENCE: bindings.r2({ name: bucket }),
      CFLAG_AUTHORITY_ENABLED: bindings.json(true),
      CFLAG_AUTHORITY_BOOTSTRAP: bindings.text("rehearsal-admin"),
      CFLAG_TEST_FAULTS: bindings.json(false),
      CFLAG_RECOVERY_TEST_CONTROLS: bindings.json(true),
    },
  },
});
