// Disposable local Workers fixture. No production binding, route, or recovery effect.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, symlink, cp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

const root=await mkdtemp(join(tmpdir(),'cflag-decision-runtime-'));
const project=process.cwd();
await symlink(resolve(project,'node_modules'),join(root,'node_modules'),'dir');
await cp(resolve(project,'workers/recovery/decision-audit.ts'),join(root,'decision-audit.ts'));
await cp(resolve(project,'workers/recovery/decision-control.ts'),join(root,'decision-control.ts'));
await writeFile(join(root,'package.json'),JSON.stringify({type:'module',devDependencies:{'@cloudflare/vite-plugin':'2.0.0-rc.7',vite:'8.4.0',cf:'1.0.0-rc.7'},dependencies:{jose:'^6.2.19'}}));
await cp(resolve(project,'package-lock.json'),join(root,'package-lock.json'));
await writeFile(join(root,'index.ts'),`export { RecoveryDecisionAudit } from './decision-audit';\nimport { handleRecoveryDecisionRequest } from './decision-control';\nexport default { async fetch(req, env) { const url = new URL(req.url); const synthetic = new Request('https://recovery.example.test'+url.pathname, req); return handleRecoveryDecisionRequest(synthetic, env); } };\n`);
await writeFile(join(root,'cloudflare.config.ts'),`import {bindings,defineConfig,exports} from 'cf/config';\nconst name='cflag-recovery-decision-fixture';\nexport default defineConfig({worker:{name,entrypoint:'./index.ts',compatibilityDate:'2026-11-30',workersDev:false,previewUrls:false,exports:{RecoveryDecisionAudit:exports.durableObject({storage:'sqlite'})},env:{CFLAG_RECOVERY_DECISION_ENABLED:bindings.json(true),CFLAG_RECOVERY_ACCESS_ISSUER:bindings.text('https://fixture.cloudflareaccess.com'),CFLAG_RECOVERY_ACCESS_AUDIENCE:bindings.text('recovery-aud'),CFLAG_RECOVERY_CONTROL_ORIGIN:bindings.text('https://recovery.example.test'),CFLAG_RECOVERY_DECISION_ACTORS:bindings.json(['7335d417-61da-459d-899c-0a01c76a2f94']),CFLAG_PROJECT:bindings.text('fixture'),CFLAG_ENVIRONMENT:bindings.text('local'),CFLAG_TEST_FAULTS:bindings.json(true),CFLAG_RECOVERY_DECISION_TEST_KEYS:bindings.json(JSON.parse(process.env.CFLAG_SYNTHETIC_KEYS)),RECOVERY_DECISION_AUDIT:bindings.durableObject({worker:name,exportName:'RecoveryDecisionAudit'})}}});\n`);
await writeFile(join(root,'vite.config.ts'),`import {cloudflare} from '@cloudflare/vite-plugin';\nimport {defineConfig} from 'vite';\nexport default defineConfig({plugins:[cloudflare({remoteBindings:false,persistState:{path:process.env.CFLAG_STATE_DIR}})],server:{host:'127.0.0.1',strictPort:true}});\n`);
const pair=await generateKeyPair('RS256',{extractable:true});
const jwk={...await exportJWK(pair.publicKey),kid:'synthetic',alg:'RS256',use:'sig'};
const token=await new SignJWT({type:'app'}).setProtectedHeader({alg:'RS256',kid:'synthetic'}).setIssuer('https://fixture.cloudflareaccess.com').setAudience('recovery-aud').setSubject('7335d417-61da-459d-899c-0a01c76a2f94').setExpirationTime('1h').sign(pair.privateKey);
const env={...process.env,CFLAG_STATE_DIR:join(root,'state'),CFLAG_SYNTHETIC_KEYS:JSON.stringify({keys:[jwk]})};
for(const name of Object.keys(env))if(name.startsWith('CLOUDFLARE_')||name.startsWith('CF_API_'))delete env[name];
let server,output='',launch=0;
const base='http://127.0.0.1:18818/v1/recovery/decision-requests';
async function post(payload= {action:'request_reopen',generation:3,evidenceDigest:'a'.repeat(64)}) {return fetch(base,{method:'POST',headers:{'Cf-Access-Jwt-Assertion':token,Origin:'https://recovery.example.test','Content-Type':'application/json','Idempotency-Key':'00000000-0000-4000-8000-000000000001'},body:JSON.stringify(payload)});}
async function start(){env.CLOUDFLARE_DEV_REGISTRY_PATH=join(root,`registry-${launch++}`);server=spawn(join(root,'node_modules/.bin/cf'),['dev','--','--port','18818'],{cwd:root,env,stdio:['ignore','pipe','pipe'],detached:true});server.stdout.on('data',d=>output+=d);server.stderr.on('data',d=>output+=d);for(let i=0;i<120;i++){if(server.exitCode!==null)throw Error(`Runtime exited: ${output}`);try{const r=await fetch('http://127.0.0.1:18818/');if(r.status) return;}catch{} await delay(500)}throw Error(`Runtime unavailable: ${output}`)}
async function stop(){if(!server||server.exitCode!==null)return;const done=new Promise(resolve=>server.once('exit',resolve));process.kill(-server.pid,'SIGTERM');await done;server=undefined;}
try{await start();let result=await post();assert.equal(result.status,202,await result.clone().text());assert.deepEqual(await result.json(),{status:'recorded',effect:'request_recorded_only'});await stop();await start();result=await post();assert.equal(result.status,200,await result.clone().text());assert.equal((await result.json()).status,'duplicate');assert.equal((await post({action:'request_reopen',generation:4,evidenceDigest:'a'.repeat(64)})).status,409);console.log('PASS decision-request audit survives local Workers restart and rejects conflicting replay');}finally{await stop();await rm(root,{recursive:true,force:true})}
