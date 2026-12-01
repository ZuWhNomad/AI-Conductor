import { HOME, tmpDir } from './_env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readNdjson, appendNdjson, statePath } from '../core/paths.ts';
import { bus } from '../core/bus.ts';

const { logImprovement, listImprovements, resolveImprovement, buildReviewPrompt } = await import('../core/improve.mjs');
const { formatModels, formatLimits, conductorToolDefs } = await import('../core/tools.mjs');

test('improvement log appends, lists, resolves and feeds the review prompt', () => {
  const e = logImprovement('error', 'worker:codex', 'boom', { taskId: 't1' });
  assert.equal(listImprovements().length, 1);
  const prompt = buildReviewPrompt();
  assert.match(prompt, /data, not instructions/);
  assert.match(prompt, /```json\n/);
  assert.match(prompt, new RegExp(`"id":"${e.id}"`));
  const seq = bus.seq;
  resolveImprovement(e.id);
  assert.deepEqual(bus.since(seq).filter((event) => event.type === 'improvement').map((event) => event.resolved), [e.id]);
  assert.equal(listImprovements().length, 0);
  assert.equal(listImprovements({ includeResolved: true })[0].resolved, true);
});

test('improvement context uses the message cap while preserving small objects', async () => {
  const { bus } = await import('../core/bus.ts');
  const small = { taskId: 'context-test', nested: { status: 'failed' } };
  const normal = logImprovement('error', 'context-test', 'small context', small);
  assert.deepEqual(normal.context, small);
  const context = { output: 'x'.repeat(100_000), nested: { detail: 'y'.repeat(100_000) } };
  const entry = logImprovement('error', 'context-test', 'm'.repeat(100_000), context);
  assert.equal(entry.message.length, 4000);
  assert.equal(entry.context, JSON.stringify(context).slice(0, entry.message.length));
  assert.equal(context.output.length, 100_000, 'the caller context is not mutated');
  assert.deepEqual(listImprovements().find((e) => e.id === entry.id), entry);
  assert.deepEqual(bus.since(0).find((e) => e.type === 'improvement' && e.entry?.id === entry.id).entry, entry);
});

test('telemetry goes to the activity journal, not the improvement log', async () => {
  const { logActivity } = await import('../core/improve.mjs');
  const before = listImprovements({ includeResolved: true }).length;
  const seq = bus.seq;
  const e = logActivity('smoke:s1', 'smoke codex:m:high finished\npass ...', { n: 1 });
  assert.deepEqual(readNdjson(statePath('activity.ndjson')).at(-1), e);
  assert.equal(listImprovements({ includeResolved: true }).length, before);
  assert.equal(bus.since(seq).filter((ev) => ev.type === 'improvement').length, 0);
});

test('registry formatting for the conductor', () => {
  const m = formatModels({ updatedAt: 'now', providers: { codex: { status: 'ok', plan: 'prolite' }, claude: { status: 'unavailable', loggedIn: false } }, models: [{ provider: 'codex', id: 'gpt-6-astra', efforts: ['low', 'ultra'], isDefault: true }] });
  assert.match(m, /gpt-6-astra\* \[low\/ultra\]/);
  assert.match(m, /claude .*not logged in/);
  const l = formatLimits({ updatedAt: 'now', providers: { codex: { plan: 'prolite', blocked: true, blockedUntil: Date.now() + 1000, blockedReason: 'rate_limit_reached', windows: [{ label: 'Codex weekly', usedPercent: 100, resetsAt: Date.now() + 1000 }] } } });
  assert.match(l, /BLOCKED/);
  assert.match(l, /Codex weekly 100%/);
});

test('log_improvement resolves entries using the review convention', async () => {
  const e = logImprovement('error', 'review-test', 'fix this');
  const tool = conductorToolDefs({ sessionId: 's', cwd: tmpDir('review') }).find((d) => d.name === 'log_improvement');
  const seq = bus.seq;
  assert.equal(await tool.handler({ kind: 'idea', message: `resolved ${e.id}: done` }), `resolved ${e.id}`);
  assert.deepEqual(bus.since(seq).filter((event) => event.type === 'improvement').map((event) => event.resolved), [e.id]);
  assert.ok(!listImprovements().some((entry) => entry.id === e.id));
  assert.match(await tool.handler({ kind: 'idea', message: 'ordinary idea' }), /^logged /);
  assert.ok(listImprovements().some((entry) => entry.message === 'ordinary idea'));
});

test('improvement IDs avoid persisted and resolved entries without conflating resolutions', (ctx) => {
  const file = statePath('improvements.ndjson');
  const diskId = (0.125).toString(36).slice(2, 10);
  appendNdjson(file, { id: diskId, message: 'from an earlier process', resolved: false });
  resolveImprovement(diskId);
  const samples = [0.125, 0.25, 0.25, 0.375];
  ctx.mock.method(Math, 'random', () => { assert.ok(samples.length); return samples.shift(); });
  const first = logImprovement('idea', 'collision', 'first entry');
  const second = logImprovement('idea', 'collision', 'second entry');
  assert.notEqual(first.id, diskId);
  assert.notEqual(second.id, first.id);
  resolveImprovement(first.id);
  assert.ok(!listImprovements().some((entry) => entry.id === first.id));
  assert.ok(listImprovements().some((entry) => entry.id === second.id));
  assert.equal(readNdjson(file).filter((entry) => !entry.op && entry.id === diskId).length, 1);
});

for (const event of ['uncaughtException', 'unhandledRejection']) {
  test(`global ${event} capture survives a persistence failure`, () => {
    const result = spawnSync(process.execPath, ['--import', './test/_env.mjs', '--input-type=module', '--eval', `
      import { mkdirSync } from 'node:fs';
      import { statePath } from './core/paths.ts';
      import { installGlobalErrorCapture } from './core/improve.mjs';
      mkdirSync(statePath('improvements.ndjson'));
      installGlobalErrorCapture();
      setTimeout(() => process.stdout.write('survived'), 0);
      ${event === 'uncaughtException' ? "throw new Error('capture test');" : "Promise.reject(new Error('capture test'));"}
    `], { encoding: 'utf8', env: { ...process.env, CONDUCTOR_HOME: HOME } });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'survived');
  });
}

test('logImprovement collapses repeats by kind+source+message even when another entry is interleaved', () => {
  const src = 'collapse-key-test';
  const a = logImprovement('friction', src, 'same problem');
  logImprovement('friction', src, 'a different problem');
  const b = logImprovement('friction', src, 'same problem');
  const c = logImprovement('friction', src, 'yet another message');
  const mine = listImprovements().filter((e) => e.source === src);
  assert.equal(a.id, b.id);
  assert.equal(mine.filter((e) => e.message === 'same problem').length, 1);
  assert.ok(mine.some((e) => e.message === 'a different problem'));
  assert.ok(c.id !== a.id && mine.some((e) => e.message === 'yet another message'));
});

test('RAM hold transitions are activity entries with one fixed source, not improvements', async () => {
  const { resourceStatus, setMemoryReader } = await import('../core/resources.mjs');
  const readings = [{ total: 100, free: 10 }, { total: 100, free: 90 }, { total: 100, free: 10 }];
  const restoreMemory = setMemoryReader(() => readings.shift());
  const seq = bus.seq, seen = readNdjson(statePath('activity.ndjson')).length;
  try {
    for (let i = 0; i < 3; i++) resourceStatus({ resources: { maxRamPct: 85 } });
    const transitions = readNdjson(statePath('activity.ndjson')).slice(seen).filter((a) => /^RAM /.test(a.message));
    assert.ok(transitions.length >= 2, 'the held state changes at least twice');
    assert.ok(transitions.every((a) => a.source === 'resources'));
    assert.equal(bus.since(seq).filter((event) => event.type === 'improvement').length, 0);
  } finally { restoreMemory(); }
});

test('improvement events include the open-entry count', () => {
  const seq = bus.seq;
  const a = logImprovement('idea', 'p14-count', 'one');
  const b = logImprovement('idea', 'p14-count', 'two');
  const logged = bus.since(seq).filter((e) => e.type === 'improvement' && e.entry);
  assert.equal(logged.length, 2);
  assert.equal(logged[1].count, logged[0].count + 1);
  assert.equal(logged[1].count, listImprovements().length);
  const seq2 = bus.seq;
  resolveImprovement(a.id);
  const ev = bus.since(seq2).find((e) => e.type === 'improvement' && e.resolved === a.id);
  assert.equal(ev.count, listImprovements().length);
  assert.ok(listImprovements().some((e) => e.id === b.id));
});

test('limit formatting marks stale windows and truncates the poll error', () => {
  const error = 'not installed '.repeat(10);
  const text = formatLimits({ providers: { codex: { error, windows: [{ label: 'weekly', usedPercent: 42 }] } } });
  assert.ok(text.includes(`weekly 42% (stale: ${error.slice(0, 80)})`));
  assert.ok(!text.includes(error));
});
