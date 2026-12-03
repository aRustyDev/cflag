import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { apiWorker, appWorker, reportWorker } from "./cloudflare.config";
export default defineConfig({ cacheDir: ".vite-apphold-cache", plugins: [cloudflare({ auxiliaryWorkers: [{ config: apiWorker }, { config: appWorker }, { config: reportWorker }], remoteBindings: false, persistState: false })], server: { host: "127.0.0.1", strictPort: true } });
