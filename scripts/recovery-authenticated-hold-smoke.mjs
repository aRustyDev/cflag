// Node/SQLite shim: signed request handler, journal and real coordinator.
// This does not emulate Workers RPC or independently retained audit evidence.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { RecoveryAdmission } from "../workers/recovery/admission.ts";
import { RecoveryDecisionAudit } from "../workers/recovery/decision-audit.ts";
import { handleRecoveryDecisionRequest } from "../workers/recovery/decision-control.ts";
function sqlite() {
  const db = new DatabaseSync(":memory:"); let failSync = false;
  const storage = {
    sql: { exec(query, ...args) {
      const statement = db.prepare(query);
      if (/^(SELECT|WITH)\b/i.test(query.trim()) || /\bRETURNING\b/i.test(query)) {
        const rows = statement.all(...args);
        return { toArray: () => rows, one: () => { assert.equal(rows.length, 1); return rows[0]; } };
      }
      const result = statement.run(...args);
      return { rowsWritten: Number(result.changes), toArray: () => [] };
    } },
    transactionSync(fn) { db.exec("BEGIN"); try { const result = fn(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; } },
    async sync() { if (failSync) throw new Error("lost acknowledgement"); },
  };
  return { db, storage, setFailed(value) { failSync = value; } };
}
const gateStore = sqlite(), auditStore = sqlite();
const gateEnv = { CFLAG_RECOVERY_AUTH_HOLD_ENABLED: true, CFLAG_PROJECT: "p", CFLAG_ENVIRONMENT: "local" };
const gate = new RecoveryAdmission({ storage: gateStore.storage }, gateEnv);
const audit = new RecoveryDecisionAudit({ storage: auditStore.storage }, {});
gateStore.db.prepare("UPDATE recovery_admission SET state = 'open' WHERE id = 1").run();
const keys = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(keys.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
const issuer = "https://fixture.cloudflareaccess.com", audience = "recovery-aud", origin = "https://recovery.example.test";
const token = async subject => new SignJWT({ type: "app" }).setProtectedHeader({ alg: "RS256", kid: "fixture" }).setIssuer(issuer).setAudience(audience).setSubject(subject).setExpirationTime("1h").sign(keys.privateKey);
let calls = 0, loseResponse = false;
const env = { CFLAG_RECOVERY_DECISION_ENABLED: true, CFLAG_RECOVERY_AUTH_HOLD_ENABLED: true, CFLAG_RECOVERY_ACCESS_ISSUER: issuer, CFLAG_RECOVERY_ACCESS_AUDIENCE: audience, CFLAG_RECOVERY_CONTROL_ORIGIN: origin, CFLAG_RECOVERY_DECISION_ACTORS: ["alice"], CFLAG_PROJECT: "p", CFLAG_ENVIRONMENT: "local", CFLAG_TEST_FAULTS: true, CFLAG_RECOVERY_DECISION_TEST_KEYS: { keys: [jwk] }, RECOVERY_DECISION_AUDIT: { getByName: () => audit }, RECOVERY_AUTH_HOLD: { getByName: name => { assert.equal(name, "recovery/p/local"); return { async requestAuthenticatedHold(input) { calls++; const result = await gate.requestAuthenticatedHold(input); if (loseResponse) throw new Error("lost RPC response"); return result; } }; } } };
const requestId = "00000000-0000-4000-8000-000000000001", alice = await token("alice"), stranger = await token("stranger");
function request(jwt, id, generation = 0, digest = "a".repeat(64), action = "start_hold") {
  return new Request(`${origin}/v1/recovery/decision-requests`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": jwt, Origin: origin, "Content-Type": "application/json", "Idempotency-Key": id }, body: JSON.stringify({ action, generation, evidenceDigest: digest }) });
}
try {
  assert.equal((await handleRecoveryDecisionRequest(request(stranger, requestId), env)).status, 403); assert.equal(calls, 0);
  assert.equal((await handleRecoveryDecisionRequest(request(alice, requestId, 0, "a".repeat(64), "open"), env)).status, 400);
  assert.equal((await handleRecoveryDecisionRequest(request(alice, requestId, -1), env)).status, 400);
  for (const input of [
    { requestId: "INVALID", actor: "alice", scope: "p/local", generation: 0, evidenceDigest: "a".repeat(64) },
    { requestId, actor: "alice", scope: "p/production", generation: 0, evidenceDigest: "a".repeat(64) },
    { requestId, actor: "service:token", scope: "p/local", generation: 0, evidenceDigest: "a".repeat(64) },
  ]) await assert.rejects(() => gate.requestAuthenticatedHold(input), /Invalid authenticated hold/);
  assert.deepEqual(await gate.status(), { state: "open", generation: 0, active: 0 });
  assert.equal(calls, 0);
  const legacy = "00000000-0000-4000-8000-000000000010", disabled = { ...env, CFLAG_RECOVERY_AUTH_HOLD_ENABLED: false };
  assert.equal((await handleRecoveryDecisionRequest(request(alice, legacy, 0, "a".repeat(64), "request_hold"), disabled)).status, 202);
  assert.equal((await handleRecoveryDecisionRequest(request(alice, legacy), disabled)).status, 503);
  assert.equal((await handleRecoveryDecisionRequest(request(alice, legacy), env)).status, 409);
  assert.equal((await handleRecoveryDecisionRequest(request(alice, legacy, 0, "a".repeat(64), "request_hold"), env)).status, 200);
  assert.equal(calls, 0); assert.equal((await gate.status()).state, "open");
  auditStore.setFailed(true);
  assert.equal((await handleRecoveryDecisionRequest(request(alice, requestId), env)).status, 503);
  assert.equal((await gate.status()).state, "open"); assert.equal(calls, 0);
  auditStore.setFailed(false); assert(await gate.begin("report"));
  const first = await handleRecoveryDecisionRequest(request(alice, requestId), env);
  assert.equal(first.status, 202); assert.deepEqual(await gate.status(), { state: "draining", generation: 1, active: 1 });
  const replay = await handleRecoveryDecisionRequest(request(alice, requestId), env);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { status: "duplicate", effect: "historical_hold_transition_recorded", currentStateVerified: false, observedAtRequest: { state: "draining", generation: 1, active: 1 } });
  assert.equal((await handleRecoveryDecisionRequest(request(alice, requestId, 0, "b".repeat(64)), env)).status, 409);
  assert.equal((await handleRecoveryDecisionRequest(request(alice, "00000000-0000-4000-8000-000000000002", 0), env)).status, 409);
  gateStore.db.prepare("DELETE FROM recovery_operations").run();
  gateStore.db.prepare("UPDATE recovery_admission SET state = 'open', generation = 1 WHERE id = 1").run();
  assert.equal((await handleRecoveryDecisionRequest(request(alice, requestId), env)).status, 200);
  assert.deepEqual(await gate.status(), { state: "open", generation: 1, active: 0 });
  const before = calls;
  assert.equal((await handleRecoveryDecisionRequest(request(alice, "00000000-0000-4000-8000-000000000003", 1, "a".repeat(64), "request_reopen"), env)).status, 202);
  assert.equal(calls, before, "reopening remains record-only");
  // Coordinator-only PITR erases its idempotency row, but the retained journal
  // must stop completed requests from being dispatched again.
  gateStore.db.prepare("DELETE FROM recovery_authenticated_holds").run();
  gateStore.db.prepare("UPDATE recovery_admission SET state = 'open', generation = 0 WHERE id = 1").run();
  const callsBeforeRestoreReplay = calls;
  assert.equal((await handleRecoveryDecisionRequest(request(alice, requestId), env)).status, 200);
  assert.equal(calls, callsBeforeRestoreReplay);
  assert.deepEqual(await gate.status(), { state: "open", generation: 0, active: 0 });

  // A lost acknowledgement after the independent journal claims dispatch must
  // not invoke the coordinator, including on retry.
  const claimId = "00000000-0000-4000-8000-000000000004";
  let loseClaim = true;
  const claimAudit = { record: audit.record.bind(audit), completeHoldDispatch: audit.completeHoldDispatch.bind(audit), async claimHoldDispatch(id) { const result = await audit.claimHoldDispatch(id); if (loseClaim) { loseClaim = false; throw Error("lost claim response"); } return result; } };
  const claimEnv = { ...env, RECOVERY_DECISION_AUDIT: { getByName: () => claimAudit } };
  const beforeClaim = calls;
  assert.equal((await handleRecoveryDecisionRequest(request(alice, claimId), claimEnv)).status, 503);
  assert.equal((await handleRecoveryDecisionRequest(request(alice, claimId), claimEnv)).status, 503);
  assert.equal(calls, beforeClaim); assert.equal((await gate.status()).state, "open");

  // Once a coordinator call may have happened, a lost response must remain
  // pending and block automatic retries rather than guessing its outcome.
  const lostId = "00000000-0000-4000-8000-000000000005";
  loseResponse = true; assert.equal((await handleRecoveryDecisionRequest(request(alice, lostId), env)).status, 503);
  assert.deepEqual(await gate.status(), { state: "held", generation: 1, active: 0 });
  const beforeRetry = calls; loseResponse = false;
  assert.equal((await handleRecoveryDecisionRequest(request(alice, lostId), env)).status, 503);
  assert.equal(calls, beforeRetry);

  // If completion was durably recorded but the acknowledgement was lost, a
  // retry returns that historical result without calling the coordinator.
  const completedId = "00000000-0000-4000-8000-000000000006";
  let loseCompletion = true;
  const completionAudit = { record: audit.record.bind(audit), claimHoldDispatch: audit.claimHoldDispatch.bind(audit), async completeHoldDispatch(id, outcome) { const result = await audit.completeHoldDispatch(id, outcome); if (loseCompletion) { loseCompletion = false; throw Error("lost completion response"); } return result; } };
  const completionEnv = { ...env, RECOVERY_DECISION_AUDIT: { getByName: () => completionAudit } };
  assert.equal((await handleRecoveryDecisionRequest(request(alice, completedId, 1), completionEnv)).status, 503);
  const beforeCompletedRetry = calls;
  assert.equal((await handleRecoveryDecisionRequest(request(alice, completedId, 1), completionEnv)).status, 200);
  assert.equal(calls, beforeCompletedRetry);
  const invalidOutcomeId = "00000000-0000-4000-8000-000000000007";
  assert.equal(await audit.record({ requestId: invalidOutcomeId, actor: "alice", scope: "p/local", generation: 1, action: "start_hold", evidenceDigest: "a".repeat(64) }), "recorded");
  assert.deepEqual(await audit.claimHoldDispatch(invalidOutcomeId), { status: "claimed" });
  assert.equal(await audit.completeHoldDispatch(invalidOutcomeId, { result: "applied", observed: { state: "open", generation: 1, active: 0 } }), false);
  assert.equal(await audit.completeHoldDispatch(invalidOutcomeId, { result: "applied", observed: { state: "held", generation: 7, active: 0 } }), false);
  assert.deepEqual(await audit.claimHoldDispatch(invalidOutcomeId), { status: "pending" });
  gateEnv.CFLAG_RECOVERY_AUTH_HOLD_ENABLED = false;
  await assert.rejects(() => gate.requestAuthenticatedHold({ requestId, actor: "alice", scope: "p/local", generation: 1, evidenceDigest: "a".repeat(64) }), /unavailable/);
  console.log("PASS authenticated hold intent, generation, replay and uncertain response (Node/SQLite shim)");
} finally { gateStore.db.close(); auditStore.db.close(); }
