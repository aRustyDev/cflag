import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This builds disposable mixed-source simulations, not hosted Worker versions.
const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const candidate = process.env.CFLAG_CANARY_CANDIDATE_CHECKOUT;
const expectedRevision = process.env.CFLAG_CANARY_CANDIDATE_REVISION;
if (!candidate || !expectedRevision) throw new Error("Set CFLAG_CANARY_CANDIDATE_CHECKOUT and CFLAG_CANARY_CANDIDATE_REVISION");
const candidatePath = realpathSync(candidate);
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git(candidatePath, "diff", "--quiet");
git(candidatePath, "diff", "--cached", "--quiet");
const candidateRevision = git(candidatePath, "rev-parse", "HEAD");
assert.equal(candidateRevision, expectedRevision, "Candidate checkout must match the explicitly supplied revision");
const modules = realpathSync(join(candidatePath, "node_modules"));
const root = mkdtempSync(join(tmpdir(), "cflag-canary-matrix-"));
const baseApi = "cc9daabc2842d508b19a2a7fcd5ea6d844da3898ffdf6673786d44b857425321";
const fixtureSource = "7bb39af30068c1e1088846f3bc131cf650206a2446af9fde2eb0cee71c1818d4";
const fixtureFiles = ["packages/sdk/index.ts", "workers/fixture/index.ts", "workers/fixture/managed.ts", "workers/fixture/pilot.ts"];
const patch = join(project, "docs/release/staging-fixture-bridge.patch");
const classStart = "export class FixtureOperations extends DurableObject {";
const classEnd = "\nasync function operationDigest(";

function clone(name, revision, source = candidatePath) {
  const target = join(root, name);
  execFileSync("git", ["clone", "--no-hardlinks", "--no-local", source, target], { stdio: "pipe" });
  git(target, "checkout", "--detach", revision);
  symlinkSync(modules, join(target, "node_modules"), "dir");
  return target;
}
function commitSimulation(cwd, description) {
  git(cwd, "add", "--", ...fixtureFiles);
  // These commits exist only in disposable test clones; no user branch is modified.
  git(cwd, "-c", "user.name=cflag local rehearsal", "-c", "user.email=cflag-rehearsal@invalid", "-c", "commit.gpgsign=false", "commit", "--no-gpg-sign", "-m", description);
  return git(cwd, "rev-parse", "HEAD^{tree}");
}
function replaceObjectClass(workerTree, objectTree) {
  const relative = "workers/fixture/managed.ts";
  const file = join(workerTree, relative);
  const worker = readFileSync(file, "utf8"), object = readFileSync(join(objectTree, relative), "utf8");
  const start = worker.indexOf(classStart), end = worker.indexOf(classEnd, start);
  const objectStart = object.indexOf(classStart), objectEnd = object.indexOf(classEnd, objectStart);
  assert(start >= 0 && end > start && objectStart >= 0 && objectEnd > objectStart, "Fixture class boundaries changed");
  writeFileSync(file, worker.slice(0, start) + object.slice(objectStart, objectEnd) + worker.slice(end));
}
function runScenario(label, base, next, { expectFailure = false, retentionSchema = true } = {}) {
  process.stdout.write(`${label}...\n`);
  const result = spawnSync("npm", ["run", "smoke:release-rollback"], {
    cwd: project,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, CFLAG_ROLLBACK_BASE_CHECKOUT: base, CFLAG_ROLLBACK_CANDIDATE_CHECKOUT: next, CFLAG_ROLLBACK_EXPECT_RETENTION_SCHEMA: retentionSchema ? "1" : "0" },
  });
  if (result.error) throw result.error;
  const output = `${result.stdout}\n${result.stderr}`;
  if (expectFailure) {
    assert.notEqual(result.status, 0, "The original mixed-version failure was not reproduced");
    assert(output.includes("does not implement") && output.includes("isRetired") && output.includes("500 !== 200"), "The mixed-version test failed for an unexpected reason");
    console.log("PASS expected missing-isRetired RPC failure");
  } else {
    if (result.status !== 0) throw new Error(`${label} failed:\n${output}`);
    const line = result.stdout.split("\n").find(item => item.startsWith('{"result":"PASS"'));
    assert(line, "Rollback test did not emit a passing result");
    console.log(line);
  }
}

try {
  const serving = clone("serving", baseApi);
  git(serving, "checkout", fixtureSource, "--", ...fixtureFiles);
  const servingTree = commitSimulation(serving, "Assemble simulated serving baseline");
  const bridge = clone("bridge", git(serving, "rev-parse", "HEAD"), serving);
  git(bridge, "apply", patch);
  const bridgeTree = commitSimulation(bridge, "Apply simulated fixture bridge");

  // Create each hybrid from its Worker source and replace only the object class.
  // Cloudflare version assignment is not simulated by these local class combinations.
  const cases = [
    ["candidate Worker / serving object", candidatePath, serving, true, true],
    ["candidate Worker / bridge object", candidatePath, bridge, false, true],
    ["bridge Worker / candidate object", bridge, candidatePath, false, false],
    ["serving Worker / bridge object", serving, bridge, false, false],
    ["bridge Worker / serving object", bridge, serving, false, false],
  ];
  console.log(JSON.stringify({ candidate: candidateRevision, servingTree, bridgeTree, retention: "disabled" }));
  for (let i = 0; i < cases.length; i++) {
    const [label, workerTree, objectTree, expectFailure, retentionSchema] = cases[i];
    // For synthetic local commits, clone from the relevant local checkout.
    const target = join(root, `pair-${i}`);
    execFileSync("git", ["clone", "--no-hardlinks", "--no-local", workerTree, target], { stdio: "pipe" });
    symlinkSync(modules, join(target, "node_modules"), "dir");
    replaceObjectClass(target, objectTree);
    commitSimulation(target, `Simulate ${label}`);
    const baseline = i < 2 ? (i === 0 ? serving : bridge) : (i === 2 ? bridge : serving);
    runScenario(label, baseline, target, { expectFailure, retentionSchema });
  }
  console.log("PASS local canary compatibility matrix; hosted qualification remains required");
} finally {
  rmSync(root, { recursive: true, force: true });
}
