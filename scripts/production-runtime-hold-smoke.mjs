import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const root = resolve(".cloudflare/output/v1/workers");
if (process.argv[2] !== "--child") {
  for (const name of ["default", "example-prod-api", "example-prod-report"]) {
    const config = JSON.parse(await readFile(`${root}/${name}/worker.config.json`, "utf8"));
    assert.equal(config.env.CFLAG_ENVIRONMENT.value, "production");
    assert.equal(config.env.CFLAG_PRODUCTION_RELEASE_HOLD.value, true);
  }
  const child = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", "./scripts/production-runtime-hold-loader.mjs", import.meta.filename, "--child"], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  console.log(child.stdout.trim());
} else {
  const api = await import(pathToFileURL(`${root}/example-prod-api/bundle/index.js`));
  const app = await import(pathToFileURL(`${root}/default/bundle/index.js`));
  const report = await import(pathToFileURL(`${root}/example-prod-report/bundle/index.js`));
  for (const value of [true, undefined, null, "false"]) {
    const state = { CFLAG_ENVIRONMENT: "production", CFLAG_PRODUCTION_RELEASE_HOLD: value };
    const env = new Proxy(state, { get(target, key) { if (key in target) return target[key]; throw new Error(`Unexpected binding access: ${String(key)}`); } });
    const request = new Request("https://example.test/", { method: "POST" });
    assert.equal((await api.default.fetch(request, env, {})).status, 503);
    assert.equal((await app.default.fetch(request, env, {})).status, 503);
    const capture = new api.Capture({ props: { producerId: "cflag-fixture" } }, env);
    await assert.rejects(capture.append("run", []), /Production release hold/);
    await assert.rejects(capture.conversionMetric("run"), /Production release hold/);
    const runner = new report.ReportRunner({}, env);
    await assert.rejects(runner.run("job"), /Production release hold/);
    await assert.rejects(runner.aggregate("run", 0, 0), /Production release hold/);
    await assert.rejects(report.default.scheduled({ scheduledTime: 0, cron: "* * * * *" }, env), /Production release hold/);
  }
  console.log("PASS built production entry points reject before accessing application bindings");
}
