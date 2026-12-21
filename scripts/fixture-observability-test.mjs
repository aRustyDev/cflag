import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

globalThis.FixtureTestBase = class { constructor(ctx) { this.ctx = ctx; } };
let source = await readFile(new URL('../workers/fixture/managed.ts', import.meta.url), 'utf8');
source = source.replace('import { DurableObject } from "cloudflare:workers";', 'const DurableObject = globalThis.FixtureTestBase;')
  .replace('import { scopeName } from "../names";', 'const scopeName = () => "local";')
  .replace('import { evaluate, eventId, exposure, outcome, type Decision, type RunConfig } from "../../packages/sdk";', 'const evaluate = null, eventId = null, exposure = null, outcome = null;');
source += '\nexport { baselineOutcome, captureSkipOutcome };';
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { FixtureOperations, baselineOutcome, captureSkipOutcome } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
assert.equal(baselineOutcome('missing_identity'), 'baseline_missing_identity');
assert.equal(baselineOutcome('private-sentinel'), 'baseline_other');
assert.equal(captureSkipOutcome('rejected'), 'skipped_rejected');
assert.equal(captureSkipOutcome('private-sentinel'), 'skipped_rejected');
const db = new DatabaseSync(':memory:');
const storage = { sql: { exec(query, ...args) { const statement = db.prepare(query); const rows = statement.columns().length ? statement.all(...args) : (statement.run(...args), []); return { toArray: () => rows }; } }, transactionSync(fn) { return fn(); } };
const store = new FixtureOperations({ storage }, {}), events = [], original = console.log;
try {
  console.log = line => events.push(JSON.parse(line));
  await store.complete('missing-sentinel');
  await store.reserve('id-sentinel', 'digest-sentinel', '{}');
  await store.complete('id-sentinel');
  await store.complete('id-sentinel');
  assert.deepEqual(events.filter(event => event.operation === 'complete').map(event => event.outcome), ['noop', 'applied', 'noop']);
  assert.equal((await store.get('id-sentinel')).effect, 1);
  assert.doesNotMatch(JSON.stringify(events), /sentinel/);
  console.log = () => { throw new Error('telemetry unavailable'); };
  await store.complete('id-sentinel');
  assert.equal((await store.get('id-sentinel')).effect, 1);
} finally { console.log = original; db.close(); }
console.log('PASS fixture completion distinguishes applied from no-op');
