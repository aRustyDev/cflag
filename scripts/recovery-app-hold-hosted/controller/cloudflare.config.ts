import { bindings, defineConfig } from "cf/config";
const remote = process.env.CFLAG_APP_HOLD_WORKER_NAME ?? "";
if (!/^cflag-recovery-apphold-[a-f0-9]{12}$/.test(remote)) throw new Error("An isolated app-hold rehearsal Worker is required");
export default defineConfig({ worker: { name: `${remote}-controller`, entrypoint: "./worker.ts", compatibilityDate: "2026-11-30", workersDev: false, previewUrls: false, env: { RECOVERY: bindings.worker({ worker: remote, dev: { remote: true } }) } } });
