import { defineConfig } from "cf/config";
import { apiWorker } from "../../cloudflare.config.ts";
// The bootstrap version has the final classes and synthetic namespace bindings,
// but omits the not-yet-created report Worker. It is never public or invoked.
const { REPORT_RUNNER: _report, ...env } = apiWorker.env;
export default defineConfig({ worker: { ...apiWorker, entrypoint: "../../../../workers/api/index.ts", env } });
