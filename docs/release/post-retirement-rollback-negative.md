# Post-retirement rollback negative check

This disposable local test demonstrates a known unsafe rollback. It retires a synthetic run on candidate source `76db3d0c5c5d3baaa9524cc169b8c6ca7907b99cad8676341b1d50ddcf39de39`, confirms the current fixture rejects a delayed retry, starts an assembled older source against the same local state, and checks that the same retry is accepted as a new exposure for the active run. A `PASS negative test` means the unsafe behavior was reproduced; it does **not** qualify rollback.

From the repository root with installed dependencies, assemble the older local source and run the test:

```sh
serving_dir="$(mktemp -d)"
git archive cc9daabc2842d508b19a2a7fcd5ea6d844da3898ffdf6673786d44b857425321 | tar -xf - -C "$serving_dir"
git archive 7bb39af30068c1e1088846f3bc131cf650206a2446af9fde2eb0cee71c1818d4 packages/sdk/index.ts workers/fixture/index.ts workers/fixture/managed.ts workers/fixture/pilot.ts | tar -xf - -C "$serving_dir"
ln -s "$PWD/node_modules" "$serving_dir/node_modules"
CFLAG_RETIRE_ROLLBACK_SERVING="$serving_dir" node scripts/retention-rollback-negative.mjs
```

Remove the temporary source directory after review. The script checks selected source files against the pinned revisions and verifies that the candidate runtime paths match the pinned candidate. The older checkout uses the candidate's installed dependencies, and selected source checks do not prove the complete build, configuration or runtime matches the actual staging deployment. The test uses local synthetic Flagship and disposable state, artificially ages retention verification, and simulates external cleanup. It does not exercise hosted version assignment, production data, a real privacy deletion, or an approved recovery hold. Never use it to select or deploy a rollback version; keep rollback after retirement held until a compatible procedure is independently qualified.
