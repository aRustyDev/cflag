import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
export default defineConfig({ cacheDir: ".vite-apphold-bootstrap-gate", plugins: [cloudflare({ remoteBindings: false, persistState: false })], server: { host: "127.0.0.1", strictPort: true } });
