// Disposable local Workers fixture. No production binding, route, or recovery effect.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, symlink, cp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

const root=await mkdtemp(join(tmpdir(),'cflag-auth-hold-runtime-'));
const project=process.cwd();
await symlink(resolve(project,'node_modules'),join(root,'node_modules'),'dir');
// Preserve the source tree: the integrated coordinator imports ../names and
// type references from adjacent packages. Copying only flattened files breaks
// the integrated candidate and can accidentally test a different module graph.
await cp(resolve(project,'workers'),join(root,'workers'),{recursive:true});
await cp(resolve(project,'packages'),join(root,'packages'),{recursive:true});
await writeFile(join(root,'package.json'),JSON.stringify({type:'module',devDependencies:{'@cloudflare/vite-plugin':'2.0.0-rc.7',vite:'8.4.0',cf:'1.0.0-rc.7'},dependencies:{jose:'^6.2.19'}}));
await cp(resolve(project,'package-lock.json'),join(root,'package-lock.json'));
await writeFile(join(root,'index.ts'),`export { RecoveryDecisionAudit } from './workers/recovery/decision-audit';\nexport { RecoveryAdmission } from './workers/recovery/admission';\nimport { handleRecoveryDecisionRequest } from './workers/recovery/decision-control';\nexport default { async fetch(req, env) { const url = new URL(req.url); const gate=env.RECOVERY_AUTH_HOLD.getByName('recovery/fixture/local'); if(url.pathname==='/test/open')return Response.json(await gate.open(Number(url.searchParams.get('generation')))); if(url.pathname==='/test/begin')return Response.json(await gate.begin('report')); if(url.pathname==='/test/status')return Response.json(await gate.status()); if(url.pathname==='/test/finish')return Response.json(await gate.finish(url.searchParams.get('id'))); const synthetic = new Request('https://recovery.example.test'+url.pathname, req); const fake={...env}; if(req.headers.get('X-Test-Fault')==='lost-claim'){ const actual=env.RECOVERY_DECISION_AUDIT; fake.RECOVERY_DECISION_AUDIT={getByName:n=>{const a=actual.getByName(n);return {record:i=>a.record(i),completeHoldDispatch:(id,x)=>a.completeHoldDispatch(id,x),async claimHoldDispatch(id){await a.claimHoldDispatch(id);throw Error('lost claim reply')}}}}; } if(req.headers.get('X-Test-Fault')==='lost-coordinator'){ const actual=env.RECOVERY_AUTH_HOLD; fake.RECOVERY_AUTH_HOLD={getByName:n=>{const g=actual.getByName(n);return {async requestAuthenticatedHold(i){await g.requestAuthenticatedHold(i);throw Error('lost coordinator reply')}}}}; } return handleRecoveryDecisionRequest(synthetic, fake); } };\n`);
await writeFile(join(root,'cloudflare.config.ts'),`import {bindings,defineConfig,exports} from 'cf/config';\nconst name='cflag-recovery-decision-fixture';\nexport default defineConfig({worker:{name,entrypoint:'./index.ts',compatibilityDate:'2026-11-30',workersDev:false,previewUrls:false,exports:{RecoveryDecisionAudit:exports.durableObject({storage:'sqlite'}),RecoveryAdmission:exports.durableObject({storage:'sqlite'})},env:{CFLAG_RECOVERY_AUTH_HOLD_ENABLED:bindings.json(true),CFLAG_RECOVERY_TEST_CONTROLS:bindings.json(true),RECOVERY_AUTH_HOLD:bindings.durableObject({worker:name,exportName:'RecoveryAdmission'}),CFLAG_RECOVERY_DECISION_ENABLED:bindings.json(true),CFLAG_RECOVERY_ACCESS_ISSUER:bindings.text('https://fixture.cloudflareaccess.com'),CFLAG_RECOVERY_ACCESS_AUDIENCE:bindings.text('recovery-aud'),CFLAG_RECOVERY_CONTROL_ORIGIN:bindings.text('https://recovery.example.test'),CFLAG_RECOVERY_DECISION_ACTORS:bindings.json(['7335d417-61da-459d-899c-0a01c76a2f94']),CFLAG_PROJECT:bindings.text('fixture'),CFLAG_ENVIRONMENT:bindings.text('local'),CFLAG_TEST_FAULTS:bindings.json(true),CFLAG_RECOVERY_DECISION_TEST_KEYS:bindings.json(JSON.parse(process.env.CFLAG_SYNTHETIC_KEYS)),RECOVERY_DECISION_AUDIT:bindings.durableObject({worker:name,exportName:'RecoveryDecisionAudit'})}}});\n`);
await writeFile(join(root,'vite.config.ts'),`import {cloudflare} from '@cloudflare/vite-plugin';\nimport {defineConfig} from 'vite';\nexport default defineConfig({plugins:[cloudflare({remoteBindings:false,persistState:{path:process.env.CFLAG_STATE_DIR}})],server:{host:'127.0.0.1',strictPort:true}});\n`);
const pair=await generateKeyPair('RS256',{extractable:true});
const jwk={...await exportJWK(pair.publicKey),kid:'synthetic',alg:'RS256',use:'sig'};
const token=await new SignJWT({type:'app'}).setProtectedHeader({alg:'RS256',kid:'synthetic'}).setIssuer('https://fixture.cloudflareaccess.com').setAudience('recovery-aud').setSubject('7335d417-61da-459d-899c-0a01c76a2f94').setExpirationTime('1h').sign(pair.privateKey);
const env={...process.env,CFLAG_STATE_DIR:join(root,'state'),CFLAG_SYNTHETIC_KEYS:JSON.stringify({keys:[jwk]})};
for(const name of Object.keys(env))if(name.startsWith('CLOUDFLARE_')||name.startsWith('CF_API_'))delete env[name];
let server,output='',launch=0;
const base='http://127.0.0.1:18821/v1/recovery/decision-requests';
async function post(payload= {action:'start_hold',generation:0,evidenceDigest:'a'.repeat(64)}, key='00000000-0000-4000-8000-000000000001', fault='') {return fetch(base,{method:'POST',headers:{'Cf-Access-Jwt-Assertion':token,Origin:'https://recovery.example.test','Content-Type':'application/json','Idempotency-Key':key,...(fault?{'X-Test-Fault':fault}:{})},body:JSON.stringify(payload)});}
async function start(){env.CLOUDFLARE_DEV_REGISTRY_PATH=join(root,`registry-${launch++}`);server=spawn(join(root,'node_modules/.bin/cf'),['dev','--','--port','18821'],{cwd:root,env,stdio:['ignore','pipe','pipe'],detached:true});server.stdout.on('data',d=>output+=d);server.stderr.on('data',d=>output+=d);for(let i=0;i<120;i++){if(server.exitCode!==null)throw Error(`Runtime exited: ${output}`);try{const r=await fetch('http://127.0.0.1:18821/');if(r.status) return;}catch{} await delay(500)}throw Error(`Runtime unavailable: ${output}`)}
async function stop(){if(!server||server.exitCode!==null)return;const done=new Promise(resolve=>server.once('exit',resolve));process.kill(-server.pid,'SIGTERM');await done;server=undefined;}
async function control(path){const r=await fetch('http://127.0.0.1:18821'+path);assert.equal(r.status,200,await r.clone().text());return r.json()}
try {
  await start(); assert.equal(await control('/test/open?generation=0'),true);
  const lease=await control('/test/begin'); assert(lease?.id);
  let r=await post(); assert.equal(r.status,202,await r.clone().text());
  assert.deepEqual(await control('/test/status'),{state:'draining',generation:1,active:1});
  await stop(); await start(); assert.deepEqual(await control('/test/status'),{state:'draining',generation:1,active:1});
  r=await post(); assert.equal(r.status,200,await r.clone().text()); assert.equal((await r.json()).status,'duplicate');
  assert.equal(await control('/test/finish?id='+lease.id),true); assert.equal(await control('/test/open?generation=1'),true);
  r=await post(); assert.equal(r.status,200); assert.deepEqual(await control('/test/status'),{state:'open',generation:1,active:0});
  const next={action:'start_hold',generation:1,evidenceDigest:'a'.repeat(64)}, claimId='00000000-0000-4000-8000-000000000002';
  r=await post(next,claimId,'lost-claim'); assert.equal(r.status,503); assert.deepEqual(await control('/test/status'),{state:'open',generation:1,active:0});
  await stop(); await start(); r=await post(next,claimId); assert.equal(r.status,503); assert.deepEqual(await control('/test/status'),{state:'open',generation:1,active:0});
  const lostId='00000000-0000-4000-8000-000000000003';
  r=await post(next,lostId,'lost-coordinator'); assert.equal(r.status,503); assert.deepEqual(await control('/test/status'),{state:'held',generation:2,active:0});
  await stop(); await start(); r=await post(next,lostId); assert.equal(r.status,503); assert.deepEqual(await control('/test/status'),{state:'held',generation:2,active:0});
  console.log('PASS authenticated hold, uncertain claim and lost response survive local Workers restart without redispatch');
} finally {await stop();await rm(root,{recursive:true,force:true})}
