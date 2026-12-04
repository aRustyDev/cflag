// Resolve and transpile TypeScript imports for this Node-only test.
import { readFile } from "node:fs/promises";
import ts from "typescript";
export async function resolve(specifier, context, nextResolve) {
  try { return await nextResolve(specifier, context); }
  catch (error) {
    if (!['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes(error.code) || !specifier.startsWith(".")) throw error;
    try { return await nextResolve(`${specifier}.ts`, context); }
    catch { return nextResolve(`${specifier}/index.ts`, context); }
  }
}
export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && url.endsWith(".json")) {
    return { format: "module", source: `export default ${await readFile(new URL(url), "utf8")};`, shortCircuit: true };
  }
  if (url.startsWith("file:") && url.endsWith(".ts")) {
    const source = await readFile(new URL(url), "utf8");
    return { format: "module", source: ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText, shortCircuit: true };
  }
  return nextLoad(url, context);
}
