import assert from "node:assert/strict";
import { manifestMatches, storeManifest } from "./evidence.ts";

const values = new Map();
const bucket = {
  async put(key, value, options) {
    assert.equal(options.onlyIf.get("If-None-Match"), "*");
    if (values.has(key)) return null;
    values.set(key, value);
    return { key };
  },
  async get(key) {
    const value = values.get(key);
    return value === undefined ? null : { size: new TextEncoder().encode(value).length, text: async () => value };
  },
};
const manifest = [{ name: "catalog", bookmark: "synthetic-catalog" }, { name: "main", bookmark: "synthetic-facts" }];
const digest = await storeManifest(bucket, manifest);
assert.match(digest, /^[0-9a-f]{64}$/);
assert.equal(await storeManifest(bucket, manifest), digest, "identical replay must be safe");
assert.equal(await manifestMatches(bucket, manifest), true);
assert.equal(await manifestMatches(bucket, manifest, true), false, "missing copy must hold restore");
const key = `synthetic-checkpoints/${digest}.json`;
values.set(key, "different");
assert.equal(await manifestMatches(bucket, manifest), false, "changed copy must hold restore");
assert.equal(await storeManifest(bucket, manifest), null, "a conditional conflict cannot overwrite changed evidence");
const unavailable = { async put() { throw Error("unavailable"); }, async get() { throw Error("unavailable"); } };
assert.equal(await storeManifest(unavailable, manifest), null);
assert.equal(await manifestMatches(unavailable, manifest), false);
console.log("PASS synthetic manifest copy, replay, missing, changed and unavailable evidence");
