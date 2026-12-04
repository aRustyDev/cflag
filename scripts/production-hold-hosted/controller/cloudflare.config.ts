import { bindings, defineConfig } from "cf/config";
const remote = process.env.CFLAG_HOLD_REHEARSAL_WORKER ?? "";
if (!/^cflag-hold-rehearsal-[a-f0-9]{12}$/.test(remote)) throw new Error("An isolated hold rehearsal Worker is required");
export default defineConfig({ worker: {
  name: `${remote}-controller`, entrypoint: "./worker.ts", compatibilityDate: "2026-11-30", workersDev: false, previewUrls: false,
  env: { HOLD_TEST: bindings.worker({ worker: remote, dev: { remote: true } }), REHEARSAL_WORKER: bindings.text(remote) },
} });
