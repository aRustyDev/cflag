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
await runWithBudget(async () => {}, 1000, async () => { failures++; });
assert.equal(failures, 0);
await runWithBudget(async () => { throw new Error("failed work"); }, 1000, async error => {
  assert.match(String(error), /failed work/); failures++;
});
assert.equal(failures, 1);

const lateWork = deferred();
const timeoutObserved = deferred();
const events = [];
let settled = false;
const run = runWithBudget(async () => { await lateWork.promise; events.push("late-effect"); }, 10, async error => {
  assert.match(String(error), /budget exceeded/); events.push("failure-recorded"); timeoutObserved.resolve();
}).then(() => { settled = true; events.push("runner-returned"); });
await timeoutObserved.promise;
await new Promise(resolve => setImmediate(resolve));
assert.equal(settled, false, "timeout must not be treated as settled work");
assert.deepEqual(events, ["failure-recorded"]);
lateWork.resolve();
await run;
assert.deepEqual(events, ["failure-recorded", "late-effect", "runner-returned"]);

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
