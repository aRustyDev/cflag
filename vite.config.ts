import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { apiWorker, reportWorker, recoveryWorker } from "./cloudflare.config";

export default defineConfig({
  plugins: [cloudflare({
    auxiliaryWorkers: [{ config: apiWorker }, { config: reportWorker }, ...(recoveryWorker ? [{ config: recoveryWorker }] : [])],
    remoteBindings: false,
    persistState: { path: process.env.CFLAG_STATE_DIR ?? ".cloudflare/state" },
  })],
  server: { host: "127.0.0.1", strictPort: true },
});
