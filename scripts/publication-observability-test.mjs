import { test } from "node:test";
import assert from "node:assert/strict";
import { observePublication } from "../workers/api/telemetry.ts";

test("publication observation classifies recovery without exposing inputs or changing outcomes", async () => {
  const original = console.log, events = [];
  console.log = (line) => events.push(JSON.parse(line));
  try {
    const secret = "sentinel-private-input";
    for (const status of [200, 503, 200, 409]) {
      const result = { status, secret };
      assert.equal(await observePublication(async () => result), result);
    }
    await assert.rejects(observePublication(async () => { throw new Error(secret); }), /sentinel/);
    assert.deepEqual(events.map((event) => event.outcome), ["confirmed", "unavailable", "confirmed", "conflict", "error"]);
    for (const event of events) {
      assert.deepEqual(Object.keys(event).sort(), ["duration_ms", "event", "operation", "outcome", "role"]);
      assert.equal(event.event, "publication_completed");
      assert.equal(event.role, "api");
      assert.equal(event.operation, "publish");
      assert.ok(Number.isFinite(event.duration_ms) && event.duration_ms >= 0);
    }
    assert.doesNotMatch(JSON.stringify(events), /sentinel/);
    console.log = () => { throw new Error("sink unavailable"); };
    assert.equal((await observePublication(async () => ({ status: 200 }))).status, 200);
    await assert.rejects(observePublication(async () => { throw new Error("original"); }), /original/);
  } finally { console.log = original; }
});
