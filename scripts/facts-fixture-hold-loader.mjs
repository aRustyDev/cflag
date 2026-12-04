import { readFile } from "node:fs/promises";

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") {
    const source = "export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  }
  if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
    for (const suffix of [".ts", "/index.ts"]) {
      try { return await nextResolve(specifier + suffix, context); } catch (error) { if (error.code !== "ERR_MODULE_NOT_FOUND") throw error; }
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.endsWith(".json")) return { format: "module", shortCircuit: true, source: `export default ${await readFile(new URL(url), "utf8")};` };
  return nextLoad(url, context);
}
