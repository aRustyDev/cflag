import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

// Execute the scheduled entrypoint with deterministic local Catalog and Facts
// doubles. An attempt must reuse the pinned watermark after a failed read.
let source = await readFile(new URL('../workers/report/index.ts', import.meta.url), 'utf8');
source = source.replace('import { WorkerEntrypoint } from "cloudflare:workers";', 'class WorkerEntrypoint {}')
  .replace('import { catalogName, factsName, scopedCatalogName, scopedFactsName } from "../names";',
    'const scopedCatalogName = () => "test-catalog", scopedFactsName = () => "test-facts";')
  .replace('import { fixtureRuns } from "../api/facts";', 'const fixtureRuns = [];');
const js = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022}}).outputText;
const {default: runner} = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
const calls = [], events = [];
const id = 'sentinel-job', key = 'sentinel-lease';
let mark = null, attempts = 0, reads = 0;
const catalog = {
  async enqueueReports(time) { assert.equal(time, 100); },
  async eligibleReports(limit) { assert.equal(limit, 20); return [id]; },
  async claimReport(job) {
    assert.equal(job, id);
    attempts++;
    if (attempts === 4) return null;
    return {runId:'sentinel-run',leaseToken:key+attempts,phase:'final',asOfMs:90,watermark:mark};
  },
  async updateReport(job, lease, op, value) {
    assert.equal(job, id);
    assert.equal(lease, key + attempts);
    calls.push(op);
    if (op === 'watermark') mark = value;
    if (op === 'complete') assert.deepEqual(value, {rows:7});
    if (op === 'failure') assert.equal(value, null);
    return attempts !== 2;
  },
};
const facts = {
  async watermark(final) { assert.equal(final, true); reads++; return 7; },
  async aggregate(asOf, ceiling) {
    assert.deepEqual([asOf, ceiling],[90,7]);
    if (attempts === 1) throw Error('sentinel-unavailable');
    return {rows: ceiling};
  },
};
const env = {CATALOG:{getByName:()=>catalog}, FACTS:{getByName:()=>facts}};
const tick = () => runner.scheduled({scheduledTime:100},env);
const log = console.log;
try {
  console.log = line => events.push(JSON.parse(line));
  for (let i=0; i<4; i++) await tick();
  assert.deepEqual(events.map(row => row.outcome), ['failed','stale','completed','unclaimed']);
  for (const row of events) {
    assert.deepEqual(row, {event:'report_attempt', role:'runner', operation:'run', outcome:row.outcome, duration_ms:row.duration_ms});
    assert.ok(Number.isSafeInteger(row.duration_ms) && row.duration_ms >= 0);
  }
  assert.ok(!JSON.stringify(events).includes('sentinel'));
  console.log = () => { throw Error('sink offline'); };
  await tick();
  assert.deepEqual(calls, ['watermark','failure','complete','complete','complete']);
  assert.equal(reads, 1);
} finally { console.log = log; }
console.log(JSON.stringify({event:'fulcrum.local.scheduler', outcomes:events.map(row=>row.outcome),
  elapsedMs:events.map(row=>row.duration_ms), watermarkReads:reads, sinkLossPreserved:true}));
