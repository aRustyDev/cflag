import { bindings, defineConfig, exports } from "cf/config";
const name = process.env.CFLAG_HOLD_REHEARSAL_WORKER ?? "";
if (!/^cflag-hold-rehearsal-[a-f0-9]{12}$/.test(name)) throw new Error("An isolated hold rehearsal Worker is required");
export default defineConfig({ worker: {
  name, entrypoint: "./worker.ts", compatibilityDate: "2026-11-30", workersDev: false, previewUrls: false,
  exports: { Capture: exports.worker(), ReportRunner: exports.worker() },
  env: {
    CFLAG_ENVIRONMENT: bindings.text("production"), CFLAG_PRODUCTION_RELEASE_HOLD: bindings.json(true),
    CAPTURE: bindings.worker({ worker: name, exportName: "Capture", props: { producerId: "synthetic" } }),
    REPORT: bindings.worker({ worker: name, exportName: "ReportRunner" }),
  },
} });
