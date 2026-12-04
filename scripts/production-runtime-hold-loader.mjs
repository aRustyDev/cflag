// Minimal class shim for running built Worker entry points under Node.
// This checks early rejection only; it does not emulate the Workers runtime.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") {
    const source = "export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
