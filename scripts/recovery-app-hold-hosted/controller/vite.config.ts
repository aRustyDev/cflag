import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
export default defineConfig({ cacheDir: ".vite-apphold-controller-cache", plugins: [cloudflare({ remoteBindings: true, persistState: false })], server: { host: "127.0.0.1", strictPort: true } });
