import { bindings, defineConfig, exports } from "cf/config";
const name = process.env.CFLAG_APP_HOLD_WORKER_NAME ?? "";
if (!/^cflag-recovery-apphold-[a-f0-9]{12}$/.test(name)) throw new Error("A unique synthetic app-hold Worker name is required");
export default defineConfig({ worker: { name, entrypoint: "./worker.ts", compatibilityDate: "2026-11-30", workersDev: false, previewUrls: false, exports: { SyntheticAdmission: exports.durableObject<undefined>({ storage: "sqlite" }) }, env: { CFLAG_RECOVERY_TEST_CONTROLS: bindings.json(true) } } });
