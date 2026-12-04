import assert from "node:assert/strict";
import { runWithBudget } from "../packages/report-budget/index.ts";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

let started = false;
await assert.rejects(() => runWithBudget(async () => { started = true; }, 0, async () => {}), /Invalid report budget/);
assert.equal(started, false);
let failures = 0;
assert.deepEqual(await runWithBudget(async () => {}, 1000, async () => { failures++; }), { work: "fulfilled", timedOut: false });
assert.equal(failures, 0);
const rejected = await runWithBudget(async () => { throw new Error("failed work"); }, 1000, async error => {
  assert.match(String(error), /failed work/); failures++;
});
assert.equal(failures, 1);
assert.deepEqual(rejected, { work: "rejected", timedOut: false });

const lateWork = deferred();
const timeoutObserved = deferred();
const events = [];
let settled = false;
const run = runWithBudget(async () => { await lateWork.promise; events.push("late-effect"); }, 10, async error => {
  assert.match(String(error), /budget exceeded/); events.push("failure-recorded"); timeoutObserved.resolve();
}).then(result => { settled = true; events.push("runner-returned"); return result; });
await timeoutObserved.promise;
await new Promise(resolve => setImmediate(resolve));
assert.equal(settled, false, "timeout must not be treated as settled work");
assert.deepEqual(events, ["failure-recorded"]);
lateWork.resolve();
assert.deepEqual(await run, { work: "fulfilled", timedOut: true });
assert.deepEqual(events, ["failure-recorded", "late-effect", "runner-returned"]);

const lateRejectedWork = deferred();
const rejectedTimeout = deferred();
const rejectedRun = runWithBudget(() => lateRejectedWork.promise, 10, async () => { rejectedTimeout.resolve(); });
await rejectedTimeout.promise;
lateRejectedWork.reject(new Error("uncertain late RPC"));
assert.deepEqual(await rejectedRun, { work: "rejected", timedOut: true });

const lateReject = deferred();
const failedCallback = deferred();
let callbackSettled = false;
const errorRun = runWithBudget(() => lateReject.promise, 10, async () => {
  failedCallback.resolve(); throw new Error("failure update unavailable");
}).then(() => assert.fail("failure callback should reject"), error => { callbackSettled = true; assert.match(String(error), /failure update unavailable/); });
await failedCallback.promise;
await new Promise(resolve => setImmediate(resolve));
assert.equal(callbackSettled, false, "failure-update error must not abandon in-flight work");
lateReject.reject(new Error("late work failure"));
await errorRun;
console.log("PASS report budget failure is recorded promptly and the runner awaits late work");
