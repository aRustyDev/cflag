import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { localFlagshipAppId } from "../local-settings.ts";
import runs from "../workers/fixture/runs.json" with { type: "json" };

const stateDir = resolve(process.env.CFLAG_STATE_DIR ?? ".cloudflare/state");
const cf = resolve("node_modules/.bin/cf");
const appId = process.env.FLAGSHIP_APP_ID ?? localFlagshipAppId;
const list = spawnSync(cf, ["flagship", "apps", "flags", "list", "--app-id", appId, "--local", "--persist-to", stateDir], { encoding: "utf8" });
if (list.status !== 0) throw new Error(`Could not list local flags: ${list.stderr}`);
const flags = JSON.parse(list.stdout);
if (!Array.isArray(flags)) throw new Error("Unexpected local flag list");
if (!flags.some((flag) => flag.key === "cflag-bootstrap")) {
  const seed = spawnSync(cf, ["flagship", "apps", "flags", "create", appId, "--local", "--persist-to", stateDir,
    "--key", "cflag-bootstrap", "--default-variation", "seeded", "--enabled",
    "--variations", JSON.stringify({ seeded: { state: "seeded" } }), "--rules", "[]"], { stdio: "inherit" });
  if (seed.status !== 0) throw new Error("Could not seed local flag");
}
for (const run of Object.values(runs)) {
  if (flags.some((flag) => flag.key === run.flagKey)) continue;
  const variants = Object.fromEntries(["control", "treatment", "excluded"].map((arm) => [arm, {
    schemaVersion: run.schemaVersion, runId: run.runId, policyRevision: run.policyRevision,
    arm, startsAtMs: run.startsAtMs, endsAtMs: run.endsAtMs,
  }]));
  const rules = [
    { priority: 1, conditions: [], serve_variation: "control", rollout: { percentage: run.coveragePct / 2, attribute: "targetingKey" } },
    { priority: 2, conditions: [], serve_variation: "treatment", rollout: { percentage: run.coveragePct, attribute: "targetingKey" } },
  ];
  const seed = spawnSync(cf, ["flagship", "apps", "flags", "create", appId, "--local", "--persist-to", stateDir,
    "--key", run.flagKey, "--default-variation", "excluded", "--enabled",
    "--variations", JSON.stringify(variants), "--rules", JSON.stringify(rules)], { stdio: "inherit" });
  if (seed.status !== 0) throw new Error(`Could not seed ${run.flagKey}`);
}
const dev = spawn(cf, ["dev", "--", ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, CFLAG_STATE_DIR: stateDir, CFLAG_LOCAL_ADMIN: "1", CFLAG_POC_FIXTURES: process.env.CFLAG_POC_FIXTURES ?? "1" } });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => dev.kill(signal));
dev.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
