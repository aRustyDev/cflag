import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

globalThis.ReportTestBase = class { constructor(ctx, env) { this.env = env; } };
let source = await readFile(new URL('../workers/report/index.ts', import.meta.url), 'utf8');
source = source.replace('import { WorkerEntrypoint } from "cloudflare:workers";', 'const WorkerEntrypoint = globalThis.ReportTestBase;')
  .replace('import { catalogName, factsName, scopedCatalogName, scopedFactsName } from "../names";', 'const catalogName = "catalog", factsName = "facts", scopedCatalogName = () => "catalog", scopedFactsName = () => "facts";')
  .replace('import { fixtureRuns } from "../api/facts";', 'const fixtureRuns = [];');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { ReportRunner } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
const events = [], original = console.log;
let mode = 'success', terminal = 0;
const catalog = {
  async claimReport() { return mode === 'unclaimed' ? null : { leaseToken: 'lease-sentinel', runId: 'run-sentinel', watermark: null, phase: 'final', asOfMs: 1 }; },
  async updateReport(id, token, operation) {
    if (operation === 'watermark') return mode !== 'stale';
    if (operation === 'complete') { terminal++; return true; }
    if (operation === 'failure') return true;
  },
};
const env = { CATALOG: { getByName: () => catalog }, FACTS: { getByName: () => ({ watermark: async () => { if (mode === 'error') throw new Error('sensitive-sentinel'); return 3; }, aggregate: async () => ({}) }) } };
try {
  console.log = line => events.push(JSON.parse(line));
  const runner = new ReportRunner({}, env);
  for (mode of ['success', 'stale', 'error', 'success', 'unclaimed']) await runner.run('job-sentinel');
  assert.deepEqual(events.map(event => event.outcome), ['completed', 'stale', 'failed', 'completed', 'unclaimed']);
  assert.equal(terminal, 2);
  assert.doesNotMatch(JSON.stringify(events), /sentinel|lease|jobId|runId/);
  assert.ok(events.every(event => Number.isFinite(event.duration_ms) && event.duration_ms >= 0));
  console.log = () => { throw new Error('sink failure'); };
  mode = 'success'; await runner.run('job-sentinel'); assert.equal(terminal, 3);
} finally { console.log = original; }
console.log('PASS report completion, stale claim, fault recovery and redaction');
