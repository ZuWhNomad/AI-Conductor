import { tmpDir } from '../_env.mjs';
import { test, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { join } from 'node:path';
import { request } from 'node:http';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

// Explicit refresh/doctor calls bypass CONDUCTOR_NO_POLL. Keep their real routes,
// but replace every provider probe and the machine-specific capability catalogue.
const { PROVIDERS } = await import('../../core/providers/index.mjs');
const { loadIndex } = await import('../../core/capabilities.mjs');
const { saveConfig } = await import('../../core/config.mjs');
const originalProviders = { ...PROVIDERS };
for (const [id, provider] of Object.entries(PROVIDERS)) {
  PROVIDERS[id] = { ...provider,
    detect: mock.fn(async () => ({ installed: true, configured: true, loggedIn: true, version: 'test-version' })),
    listModels: mock.fn(async () => [{ provider: id, id: 'test-model', kind: 'agent' }]),
    account: mock.fn(async () => ({ loggedIn: true })),
    pollLimits: mock.fn(async () => ({ provider: id, windows: [], blocked: false })),
  };
}
saveConfig({ tools: { index: {
  ...Object.fromEntries(loadIndex().map(({ name }) => [name, null])),
  'test-capability': { kind: 'app', purpose: 'offline fixture' },
} } });

const unexpectedIO = [];
const rejectIO = (operation) => {
  unexpectedIO.push(operation);
  throw new Error(`unexpected external I/O: ${operation}`);
};
for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  mock.method(childProcess, method, () => rejectIO(method));
}
syncBuiltinESMExports();

const { statePath, readJson, writeJson } = await import('../../core/paths.ts');
const bootRecoveryId = 'server-boot-recovery';
writeJson(join(statePath('tasks'), `${bootRecoveryId}.json`), {
  id: bootRecoveryId, cwd: tmpDir('server-boot'), title: 'boot recovery', spec: 'resume safely', provider: 'codex', attempts: 1,
  status: 'running', createdAt: new Date(Date.now() - 1000).toISOString(), updatedAt: new Date().toISOString(),
});
const { getTask, cancelTask } = await import('../../core/tasks.mjs');
assert.equal(getTask(bootRecoveryId).status, 'running', 'module import loads without restart transitions');
const { startServer, lagVerdict, doctorReport, isIdle, taskBusyCount, updateWaitingDetail } = await import('../../server/index.mjs');
const { getModels } = await import('../../core/models.mjs');
const { CATEGORIES, ROUTED_MAX_DIFFICULTY, runRows, summarize, recordRun, rateTask } = await import('../../core/scorecard.mjs');
const { server, url } = await startServer({ port: 0 });
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', (input, options) => {
  if (new URL(input).origin !== url) return rejectIO(`fetch ${input}`);
  return realFetch(input, { ...options, redirect: 'error' });
});
afterEach(() => assert.deepEqual(unexpectedIO, [], 'caught probe errors must still fail the test'));
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  Object.assign(PROVIDERS, originalProviders);
  mock.restoreAll();
  syncBuiltinESMExports();
});

const get = (p) => fetch(url + p).then((r) => r.json());
const post = (p, b) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b || {}) }).then((r) => r.json());

test('server start recovers a running journal task after binding', async () => {
  const task = getTask(bootRecoveryId);
  assert.equal(task.status, 'queued');
  assert.equal(task.resume, true);
  assert.equal(task.recoveries, 1);
  const [{ listImprovements }, { readNdjson }] = await Promise.all([import('../../core/improve.mjs'), import('../../core/paths.ts')]);
  assert.ok(readNdjson(statePath('activity.ndjson')).some((e) => e.source === 'restart' && e.message.startsWith('restart: 1 resumed,')) && !listImprovements().some((e) => e.source === 'restart'), 'a restart summary is activity, not an improvement');
  cancelTask(bootRecoveryId);
});

test('static UI and state endpoint', async () => {
  const html = await fetch(url + '/').then((r) => r.text());
  assert.match(html, /Conductor 2\.0/);
  assert.match((await fetch(url + '/app.js')).headers.get('content-type'), /javascript/); // guard: UI served from REPO_ROOT/ui
  assert.equal((await fetch(url + '/../package.json')).status, 404);
  const st = await get('/api/state');
  assert.equal(st.version, '2.0.0');
  assert.equal(st.pid, process.pid);
  assert.equal(typeof st.improvementCount, 'number');
  assert.equal(typeof st.resources.ramPct, 'number');
  assert.equal(st.resources.maxRamPct, 85);
  assert.equal(typeof st.resources.held, 'boolean');
  assert.ok(Array.isArray(st.providers) && st.providers.some((p) => p.id === 'codex'));
  assert.equal(st.config.providers.deepseek.apiKey, null);
});

test('Grok shows an estimated usage bar even before any check-in (uncalibrated)', async () => {
  const lim = await get('/api/limits');
  const w = (lim.providers.grok?.windows || []).find((x) => x.id === 'grok:estimated');
  assert.ok(w, 'grok has a synthetic estimated window');
  assert.equal(w.estimated, true);
  assert.equal(w.calibrated, false);
  assert.equal(typeof w.usedPercent, 'number'); // a number (not blank), so the UI renders a bar
  assert.match(w.note, /uncalibrated/);
});

test('sessions, tasks, browse and SSE replay', async () => {
  const cwd = tmpDir('srv');
  const s = await post('/api/sessions', { cwd, model: 'sonnet', effort: 'low' });
  assert.equal(s.model, 'sonnet');
  const full = await get(`/api/sessions/${s.id}`);
  assert.deepEqual(full.messages, []);
  assert.equal(typeof full.seq, 'number');
  const t = await post('/api/tasks', { sessionId: s.id, cwd, spec: 'write tests' });
  assert.equal(t.status, 'queued');
  assert.equal((await get(`/api/tasks?session=${s.id}`)).length, 1);
  const bad = await fetch(url + '/api/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(bad.status, 400);
  const b = await get(`/api/browse?path=${encodeURIComponent(cwd)}`);
  assert.equal(b.hasGit, false);
  assert.ok(Array.isArray(b.dirs));

  const res = await fetch(url + '/api/events?since=0');
  const reader = res.body.getReader();
  const { value } = await reader.read();
  const chunk = new TextDecoder().decode(value);
  assert.match(chunk, /^event: hello\ndata: \{"boot":/);
  assert.equal(JSON.parse(chunk.split('\n')[1].slice(6)).boot, (await get('/api/state')).boot);
  assert.match(chunk, /event: session/);
  assert.match(chunk, /event: task/);
  await reader.cancel();
  await post(`/api/tasks/${t.id}/cancel`);
  assert.equal((await fetch(url + `/api/sessions/${s.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await get('/api/sessions')).length, 0);
});

test('session interrupt and queue cancellation routes return their result shapes', async () => {
  assert.deepEqual(await post('/api/sessions/missing/interrupt'), { ok: false, returned: [] });
  const canceled = await fetch(url + '/api/sessions/missing/queue/q1', { method: 'DELETE' }).then((r) => r.json());
  assert.deepEqual(canceled, { ok: false });

  const id = 'api-queued-session';
  const queue = [
    { id: 'api-q1', text: 'cancel through route', queuedAt: new Date().toISOString() },
    { id: 'api-q2', text: 'return through route', queuedAt: new Date().toISOString() },
  ];
  const record = { id, cwd: tmpDir('api-queued'), title: 'queue route', provider: 'codex', runtime: 'codex', model: 'test-codex', status: 'idle', queue, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  writeJson(statePath('sessions.json'), [...readJson(statePath('sessions.json'), []), record]);
  writeJson(statePath('history', `${id}.messages.json`), queue.map((q) => ({ role: 'user', text: q.text, queued: true, id: q.id })));
  const { reloadSessions } = await import('../../core/conductor.mjs');
  reloadSessions();
  const canceledLive = await fetch(url + `/api/sessions/${id}/queue/api-q1`, { method: 'DELETE' }).then((r) => r.json());
  assert.deepEqual(canceledLive, { ok: true });
  const returned = await post(`/api/sessions/${id}/interrupt`);
  assert.deepEqual(returned, { ok: false, returned: ['return through route'] });
  assert.deepEqual((await get(`/api/sessions/${id}`)).queue, []);
  await fetch(url + `/api/sessions/${id}`, { method: 'DELETE' });
});

test('POST session rating validates first, records conductor rows, and lets a later rating replace an earlier one', async () => {
  const { refreshModels } = await import('../../core/models.mjs');
  await refreshModels({ only: ['claude'] });
  const cwd = tmpDir('session-rate');
  const session = await post('/api/sessions', { cwd, provider: 'claude', model: 'test-model', effort: 'low' });
  const rate = (id, body) => fetch(url + `/api/sessions/${id}/rate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const valid = { verdict: 'pass', rounds: 1, durationMs: 10 };
  const before = runRows().length;
  const invalid = [
    ['missing-session', valid, 404],
    [session.id, { ...valid, verdict: 'fixable' }, 400],
    [session.id, { ...valid, level: 0 }, 400],
    [session.id, { verdict: 'pass', durationMs: 10 }, 400],
    [session.id, { verdict: 'pass', rounds: 1 }, 400],
    [session.id, { ...valid, failKind: 'hung' }, 400],
    [session.id, { ...valid, failKind: null }, 400],
    [session.id, { ...valid, notes: 'n'.repeat(1001) }, 400],
    [session.id, { ...valid, model: 'missing-model' }, 400],
  ];
  for (const [id, body, status] of invalid) assert.equal((await rate(id, body)).status, status, JSON.stringify(body));
  assert.equal(runRows().length, before, 'invalid requests write no score rows');

  const first = await rate(session.id, { verdict: 'fail', level: 4, rounds: 3, durationMs: 1000, failKind: 'limit', notes: 'first rating' });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).taskId, `chat-${session.id}-1`);
  const corrected = await rate(session.id, {
    verdict: 'pass', rounds: 5, durationMs: 2300,
    usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30 },
    notes: 'corrected', model: 'test-model[1m]',
  });
  assert.equal(corrected.status, 200, 'a registered model with the [1m] suffix is accepted');
  const close = await rate(session.id, { verdict: 'close', rounds: 7, durationMs: 3000, n: 2 });
  assert.equal(close.status, 200);
  const voided = await rate(session.id, { verdict: 'void', rounds: 1, durationMs: 10, n: 3 });
  assert.equal(voided.status, 200);
  assert.equal((await voided.json()).rating.op, 'void');

  const recorded = runRows().filter((r) => r.taskId === `chat-${session.id}-1`).at(-1);
  assert.deepEqual({ provider: recorded.provider, model: recorded.model, effort: recorded.effort, category: recorded.category, difficulty: recorded.difficulty, status: recorded.status, sessionId: recorded.sessionId, source: recorded.source, title: recorded.title, rounds: recorded.rounds, durationMs: recorded.durationMs, tokens: recorded.tokens }, {
    provider: 'claude', model: 'test-model[1m]', effort: 'low', category: 'conductor', difficulty: 4, status: 'done', sessionId: session.id, source: 'live', title: null, rounds: 5, durationMs: 2300,
    tokens: { in: 100, out: 30, cached: 20, write: 0, v: 2 },
  });
  const row = summarize({ shipped: false }).find((g) => g.category === 'conductor' && g.model === 'test-model' && g.effort === 'low' && g.difficulty === 4);
  assert.deepEqual({ n: row.n, rated: row.rated, pass: row.pass, close: row.close, fail: row.fail, quality: row.quality, accept: row.accept, errorRate: row.errorRate, avgRounds: row.avgRounds }, {
    n: 2, rated: 2, pass: 1, close: 1, fail: 0, quality: 0.5, accept: 0.5, errorRate: 0, avgRounds: 6,
  });
  assert.equal(CATEGORIES.includes('conductor'), false);
  const scores = await get('/api/scores?category=conductor');
  assert.match(scores.text, /claude:test-model:low \| conductor@4 \| 2 \| 2 \| 0\.50 \| 0\.50 \| 1\/0\/1\/0\/0/);
  assert.match(scores.text, /\| 6\.0 \|/);
  await fetch(url + `/api/sessions/${session.id}`, { method: 'DELETE' });
});

test('task follow-ups inherit cwd without requiring it in the request', async () => {
  const { getTask } = await import('../../core/tasks.mjs');
  const cwd = tmpDir('srv-follow-up');
  const parent = await post('/api/tasks', { cwd, spec: 'initial task' });
  Object.assign(getTask(parent.id), { status: 'done', threadId: 'test-thread' });
  const send = (body) => fetch(url + '/api/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const response = await send({ followUpOf: parent.id, spec: 'fix it' });
  assert.equal(response.status, 200);
  const follow = await response.json();
  assert.equal(follow.cwd, cwd);
  assert.equal(follow.followUpOf, parent.id);
  assert.equal(follow.threadId, 'test-thread');
  assert.equal((await get(`/api/tasks/${follow.id}`)).cwd, cwd);
  assert.equal((await send({ spec: 'new task' })).status, 400);
  assert.equal((await send({ followUpOf: parent.id, spec: '' })).status, 400);
  assert.equal((await send({ followUpOf: parent.id, spec: 42 })).status, 400);
  assert.equal((await send({ followUpOf: 'missing', spec: 'fix it' })).status, 404);
  await post(`/api/tasks/${follow.id}/cancel`);
});

test('SSE hello exposes the oldest retained event when the replay cursor has fallen behind', async () => {
  const { bus } = await import('../../core/bus.ts');
  const empty = new bus.constructor();
  assert.equal(empty.oldest, empty.seq + 1);
  const cursor = bus.seq;
  // The bus contract retains 2000 events; one more evicts the event immediately after this cursor.
  for (let i = 0; i < 2001; i++) bus.publish('replay-test');
  assert.equal(bus.oldest, cursor + 2);
  assert.equal(bus.since(cursor).length, 2000);
  const res = await fetch(url + `/api/events?since=${cursor}`);
  const reader = res.body.getReader();
  try {
    let chunk = '';
    while (!chunk.includes('\n\n')) chunk += new TextDecoder().decode((await reader.read()).value);
    const hello = JSON.parse(chunk.split('\n')[1].slice(6));
    assert.equal(hello.oldest, cursor + 2);
    assert.equal(hello.boot, (await get('/api/state')).boot);
    bus.publish('live-after-gap');
    while (!chunk.includes('live-after-gap') && !chunk.includes('replay-test')) {
      const { value, done } = await reader.read();
      if (done) break;
      chunk += new TextDecoder().decode(value);
    }
    assert.doesNotMatch(chunk, /replay-test/, 'skip replay when oldest > since+1; the client resyncs');
    assert.match(chunk, /live-after-gap/);
  } finally { await reader.cancel(); }
});

test('R47: large events evict older ones once the byte cap is passed', async () => {
  const { bus } = await import('../../core/bus.ts');
  // Create a bus instance with a small byte limit (e.g. 5000 bytes) to test byte eviction
  const capped = new bus.constructor({ max: 2000, maxBytes: 5000 });
  // Publish 3 events with 2000 bytes each
  const payload1 = 'a'.repeat(2000);
  const ev1 = capped.publish('test-1', { data: payload1 });
  assert.equal(capped.oldest, ev1.seq);
  const ev2 = capped.publish('test-2', { data: payload1 });
  assert.equal(capped.oldest, ev1.seq);

  // The 3rd event exceeds 5000 bytes total, evicting the oldest event (ev1)
  const ev3 = capped.publish('test-3', { data: payload1 });
  assert.equal(capped.oldest, ev2.seq, 'ev1 was evicted by byte limit');
  assert.ok(capped.bytes <= 5000, 'total retained bytes stays within cap');
  const replayed = capped.since(0);
  assert.equal(replayed.length, 2);
  assert.equal(Object.hasOwn(ev1, '__bytes'), false, 'published event has no __bytes property');
  assert.equal(Object.hasOwn(ev2, '__bytes'), false, 'retained event has no __bytes property');
  assert.ok(replayed.every((e) => !Object.hasOwn(e, '__bytes')), 'replayed events have no __bytes property');
});


test('resolving an improvement over HTTP publishes exactly one event', async () => {
  const { bus } = await import('../../core/bus.ts');
  const entry = await post('/api/improvements', { kind: 'idea', message: 'resolution route fixture' });
  const seq = bus.seq;
  assert.deepEqual(await post(`/api/improvements/${entry.id}/resolve`), { ok: true });
  const events = bus.since(seq).filter((e) => e.type === 'improvement' && e.resolved === entry.id);
  assert.equal(events.length, 1);
  assert.ok(!(await get('/api/improvements')).some((e) => e.id === entry.id));
});

test('API answers are redacted, including entries written before redaction existed', async () => {
  const { appendFileSync } = await import('node:fs');
  const { statePath } = await import('../../core/paths.ts');
  appendFileSync(statePath('improvements.ndjson'), JSON.stringify({ id: 'oldkey01', ts: new Date().toISOString(), kind: 'error', source: 'worker:codex', message: 'Incorrect API key provided: sk-svcac*******************fvMA.', context: {}, resolved: false }) + '\n');
  const text = JSON.stringify(await get('/api/improvements'));
  assert.match(text, /oldkey01/);
  assert.doesNotMatch(text, /fvMA/);
  assert.doesNotMatch(JSON.stringify(await get('/api/state')), /fvMA/);
});

test('job routes: unknown ids are 404, a bad start is 400, the list is an array', async () => {
  assert.equal((await fetch(url + '/api/jobs/nope1')).status, 404);
  assert.equal((await fetch(url + '/api/jobs/nope1/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);
  assert.equal((await fetch(url + '/api/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: '', cwd: tmpDir('srv-job') }) })).status, 400);
  assert.ok(Array.isArray(await get('/api/jobs')));
});

test('bad requests are client errors and leave state usable', async () => {
  const cwd = tmpDir('srv-validation');
  const send = (p, body, headers = {}) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  for (const [p, body, status] of [
    ['/api/tasks', { cwd, spec: 42 }, 400],
    ['/api/settings', 'x', 400], ['/api/settings', null, 400], ['/api/settings', [], 400],
    ['/api/sessions', { cwd: 123 }, 400], ['/api/sessions', { cwd: join(cwd, 'missing') }, 400],
    ['/api/sessions', { cwd, permissionMode: 'bogus' }, 400], ['/api/sessions/nope/messages', { text: 'hello' }, 404],
  ]) {
    assert.equal((await send(p, body)).status, status, p);
    assert.equal((await fetch(url + '/api/state')).status, 200);
  }
  assert.equal((await send('/api/settings', { conductor: null })).status, 200);
  const { DEFAULTS } = await import('../../core/config.mjs');
  assert.deepEqual((await get('/api/settings')).conductor, DEFAULTS.conductor);
  assert.equal((await send('/api/settings', { pollMinutes: 'abc' })).status, 200);
  assert.equal((await get('/api/settings')).pollMinutes, 15);
  const invalid = await fetch(url + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
  assert.equal(invalid.status, 400); assert.equal((await invalid.json()).error, 'invalid JSON body');
  assert.equal((await send('/api/settings', {}, { Origin: 'http://evil.test' })).status, 403);
  const hostStatus = await new Promise((resolve, reject) => { const req = request(url + '/api/state', { headers: { Host: 'evil.test:1' } }, (res) => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end(); });
  assert.equal(hostStatus, 403);
  const upperHost = await new Promise((resolve, reject) => { const req = request(url + '/api/state', { headers: { Host: `LOCALHOST:${new URL(url).port}` } }, (res) => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end(); });
  assert.equal(upperHost, 200, 'host check is case-insensitive');
  const huge = await fetch(url + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"x":"' + 'a'.repeat(5_100_000) + '"}' });
  assert.equal(huge.status, 413, 'oversized body gets a real 413');
  assert.equal((await send('/api/settings', {}, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await send('/api/settings', {}, { Origin: url })).status, 200);
  const file = join(cwd, 'file.txt'); writeFileSync(file, 'test');
  const browse = await fetch(url + '/api/browse?path=' + encodeURIComponent(file));
  assert.equal(browse.status, 404); assert.deepEqual(await browse.json(), { error: 'Path is not a folder' });
});

test('browse returns 404 for a missing folder', async () => {
  const missing = join(tmpDir('browse-missing'), 'absent');
  const response = await fetch(url + '/api/browse?path=' + encodeURIComponent(missing));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'Folder does not exist' });
});

test('event-loop lag: sampled live for doctor; a friction verdict only above the threshold', async (ctx) => {
  assert.equal(lagVerdict(120, 500), null);
  const v = lagVerdict(900, 500, { running: 3 });
  assert.match(v.message, /p99=900ms/); assert.equal(v.context.running, 3);
  const previousCodex = process.env.CONDUCTOR_CODEX;
  process.env.CONDUCTOR_CODEX = process.execPath; // deterministic resolution; version execution is stubbed below
  ctx.mock.method(childProcess, 'execFile', (command, args, opts, callback) => {
    if (typeof opts === 'function') { callback = opts; opts = {}; }
    const argv = Array.isArray(args) ? args : [];
    assert.ok(argv.includes('--version') || argv[argv.length - 1] === '--version' || command === process.execPath);
    const stdout = 'test-version';
    if (typeof callback === 'function') queueMicrotask(() => callback(null, stdout, ''));
    return { stdout };
  });
  syncBuiltinESMExports();
  try {
    for (const d of [await doctorReport(), await get('/api/doctor')]) {
      assert.equal(typeof d.eventLoop.p99Ms, 'number'); assert.ok(d.eventLoop.p99Ms >= 0);
      assert.equal(d.rows.find((r) => r.name === 'codex').value, 'test-version');
      assert.equal(d.rows.find((r) => r.name === 'codex').status, 'logged in');
      const claude = d.rows.find((r) => r.name === 'claude (Agent SDK)');
      assert.equal(typeof claude.value, 'string');
      assert.ok(claude.value === 'unknown' || claude.value.length > 0);
    }
    const src = readFileSync(new URL('../../server/index.mjs', import.meta.url), 'utf8');
    assert.match(src, /claudePkg\?\.version \|\| 'unknown'/);
  } finally {
    if (previousCodex === undefined) delete process.env.CONDUCTOR_CODEX;
    else process.env.CONDUCTOR_CODEX = previousCodex;
    ctx.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('doctor reports registered agent models without a price', async () => {
  const reg = getModels(), models = reg.models;
  reg.models = [...models, { provider: 'deepseek', id: 'unpriced-fixture', kind: 'agent' }, { provider: 'ollama', id: 'unpriced-local', kind: 'agent' }];
  try {
    assert.deepEqual((await import('../../server/index.mjs')).unpricedModels(reg).filter((id) => /unpriced/.test(id)), ['unpriced-fixture']);
  } finally { reg.models = models; }
});

test('doctor price check normalizes the [1m] model suffix before config lookup', async () => {
  const { loadConfig } = await import('../../core/config.mjs');
  const prices = loadConfig().scorecard.prices;
  saveConfig({ scorecard: { prices: { ...prices, 'deepseek:priced-base': { in: 1, out: 2 } } } });
  try {
    const reg = { models: [{ provider: 'deepseek', id: 'priced-base[1m]', kind: 'agent' }] };
    assert.deepEqual((await import('../../server/index.mjs')).unpricedModels(reg), []);
  } finally { saveConfig({ scorecard: { prices } }); }
});

test('auto-update idle gate ignores parked and stale tasks, but counts running and queued work', () => {
  const now = 1_000_000, quietMs = 15 * 60_000;
  const openTasks = taskBusyCount([{ status: 'parked' }, { status: 'stale' }]);
  assert.equal(openTasks, 0);
  assert.equal(isIdle({ runningSessions: 0, openTasks: 0, lastActivity: now - 60_000, now, quietMs }), false);   // a driver posted a minute ago
  assert.equal(isIdle({ runningSessions: 0, openTasks: 0, lastActivity: now - quietMs, now, quietMs }), true);
  assert.equal(isIdle({ runningSessions: 1, openTasks: 0, lastActivity: now - quietMs * 2, now, quietMs }), false);
  assert.equal(taskBusyCount([{ status: 'queued' }, { status: 'running' }, { status: 'parked' }, { status: 'stale' }]), 2);
  assert.equal(isIdle({ runningSessions: 0, openTasks, lastActivity: now - quietMs * 2, now, quietMs }), true);
  assert.equal(isIdle({ runningSessions: 0, openTasks: 2, lastActivity: now - quietMs * 2, now, quietMs }), false);
});

test('update waiting detail includes chat turns, busy tasks, and carried-over parked and stale tasks', () => {
  assert.equal(updateWaitingDetail(
    [{ status: 'running' }, { status: 'idle' }],
    [{ status: 'running' }, { status: 'queued' }, { status: 'parked', resumeAt: '2030-01-02T03:04:05.000Z' }, { status: 'stale' }],
  ), 'waiting for 1 chat turn(s), 1 running, 1 queued · carries over 1 parked (earliest 2030-01-02T03:04:05.000Z), 1 stale');
});

test('POST /api/models/refresh: no body, {} and {only:[…]} all work; junk JSON is 400', async () => {
  // The route started reading a body when `only` was added; the UI posts it both with and without one, so a bodyless
  // POST must not hang or 400. (A scoped refresh also skips the capability detection a full one triggers.)
  const send = (body) => fetch(url + '/api/models/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body }) });
  const { detectionStatus } = await import('../../core/capabilities.mjs');
  for (const body of [undefined, '{}', JSON.stringify({ only: ['grok'] }), JSON.stringify({ only: [] })]) {
    const before = Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, [p.detect.mock.callCount(), p.listModels.mock.callCount()]]));
    const capabilitiesBefore = detectionStatus();
    const r = await send(body);
    assert.equal(r.status, 200, `body: ${body}`);
    const j = await r.json();
    assert.ok(j.providers, `body: ${body}`);
    const scoped = body === JSON.stringify({ only: ['grok'] });
    for (const [id, p] of Object.entries(PROVIDERS)) {
      const calls = scoped && id !== 'grok' ? 0 : 1;
      assert.equal(p.detect.mock.callCount() - before[id][0], calls, `${id} detect, body: ${body}`);
      assert.equal(p.listModels.mock.callCount() - before[id][1], calls, `${id} list, body: ${body}`);
      assert.ok(j.models.some((m) => m.provider === id && m.id === 'test-model'));
    }
    if (scoped) assert.equal(detectionStatus(), capabilitiesBefore);
    else {
      assert.notEqual(detectionStatus(), capabilitiesBefore);
      assert.deepEqual(Object.keys(detectionStatus()), ['test-capability']);
      assert.equal(detectionStatus()['test-capability'].available, true);
    }
  }
  const beforeJunk = Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, p.detect.mock.callCount()]));
  const junk = await send('not json');
  assert.equal(junk.status, 400);
  assert.equal((await junk.json()).error, 'invalid JSON body');
  for (const [id, p] of Object.entries(PROVIDERS)) assert.equal(p.detect.mock.callCount(), beforeJunk[id], `${id} detect skipped on junk`);
  for (const path of ['/api/update', '/api/cli-update']) {
    const r = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json' });
    assert.equal(r.status, 400, path);
    assert.equal((await r.json()).error, 'invalid JSON body');
  }
});

test('saving settings replaces the update interval and off or shutdown clears it', async (ctx) => {
  const { loadConfig, saveConfig, DEFAULTS } = await import('../../core/config.mjs');
  const { stopBackgroundWork } = await import('../../server/index.mjs');
  const previous = loadConfig();
  const timers = [];
  ctx.mock.method(globalThis, 'setInterval', (_fn, ms) => {
    const timer = { ms, cleared: false, unref() { return this; } }; timers.push(timer); return timer;
  });
  ctx.mock.method(globalThis, 'clearInterval', (timer) => { if (timer) timer.cleared = true; });
  delete process.env.CONDUCTOR_NO_POLL;
  try {
    await post('/api/settings', { conductor: { autoUpdate: 'off' } });
    const initial = await post('/api/settings', { conductor: DEFAULTS.conductor });
    assert.equal(initial.conductor.autoUpdate, 'auto');
    const first = timers.find((t) => t.ms === DEFAULTS.conductor.updateCheckHours * 3_600_000);
    assert.ok(first, 'uses the default interval');
    const uncleared = timers.filter((t) => !t.cleared).length;
    await post('/api/settings', { pollMinutes: 20 });
    assert.equal(timers.filter((t) => !t.cleared).length, uncleared, 'unrelated settings do not re-arm update timers');
    await post('/api/settings', { conductor: { updateCheckHours: 2.5 } });
    assert.equal(first.cleared, true);
    const second = timers.find((t) => t.ms === 2.5 * 3_600_000);
    assert.ok(second, 'uses the saved interval without restarting the server');
    await post('/api/settings', { conductor: { autoUpdate: 'off' } });
    assert.equal(second.cleared, true);
    assert.ok(timers.filter((t) => t.ms !== DEFAULTS.ui.detectMinutes * 60_000).every((t) => t.cleared));
    await post('/api/settings', { conductor: { autoUpdate: 'ask' } });
    assert.equal(timers.at(-1).ms, 2.5 * 3_600_000);
    stopBackgroundWork();
    assert.ok(timers.every((t) => t.cleared));
  } finally { process.env.CONDUCTOR_NO_POLL = '1'; stopBackgroundWork(); saveConfig(previous); }
});

test('changing the update cadence preserves startup and busy rechecks; off cancels them', async () => {
  const { DEFAULTS } = await import('../../core/config.mjs');
  const cfg = structuredClone(DEFAULTS), timers = [];
  const timer = (fn, ms) => { const t = { fn, ms, fired: false, cleared: false, unref() { return this; } }; timers.push(t); return t; };
  // Run the timer closure with no provider or git side effects.
  const src = readFileSync(new URL('../../server/index.mjs', import.meta.url), 'utf8');
  const context = {
    loadConfig: () => cfg, process: { env: {} }, setInterval: timer, setTimeout: timer,
    clearInterval: (t) => { if (t) t.cleared = true; }, clearTimeout: (t) => { if (t) t.cleared = true; },
    conductor: { listSessions: () => [{ status: 'running' }] }, openTasks: () => [], taskBusyCount, lastActivity: Date.now(), isIdle,
    bus: { publish() {} }, updateWaitingDetail: () => '', checkForUpdates: async () => ({ git: true, behind: 1 }), lastUpdateStatus: () => ({ git: true, behind: 1 }), logImprovement() {},
  };
  runInNewContext(src.slice(src.indexOf('let updateInterval ='), src.indexOf('\nfunction serveStatic')) + '\nglobalThis.start = startUpdateChecks;', context);
  context.start();
  const startup = timers.find((t) => t.ms === 3000);
  cfg.conductor.updateCheckHours = 2.5;
  context.start({ initial: false });
  assert.equal(startup.cleared, false);
  startup.fired = true; await startup.fn(); // auto policy notices the update but defers while a conductor turn is running
  const busy = timers.find((t) => t.ms === 60_000);
  assert.ok(busy);
  busy.fired = true; await busy.fn(); // busy recheck uses the already-known update instead of fetching again
  context.start({ initial: false });
  assert.equal(busy.cleared, false);
  cfg.conductor.autoUpdate = 'off';
  context.start({ initial: false });
  assert.ok(timers.filter((t) => !t.fired).every((t) => t.cleared));
});

test('auto-update defers relaunch when work starts during applyUpdate, then relaunches on idle recheck without a second pull', async () => {
  const { DEFAULTS } = await import('../../core/config.mjs');
  const cfg = structuredClone(DEFAULTS), timers = [];
  const timer = (fn, ms) => { const t = { fn, ms, fired: false, cleared: false, unref() { return this; } }; timers.push(t); return t; };
  let running = 0, applyCalls = 0, applyRelease, applying, relaunches = 0;
  const applyResult = { updated: true, from: 'aaa', to: 'bbb', commits: 1, npmInstalled: false, npmError: null, restartNeeded: true };
  const src = readFileSync(new URL('../../server/index.mjs', import.meta.url), 'utf8');
  const context = {
    loadConfig: () => cfg, process: { env: {} }, setInterval: timer, setTimeout: timer,
    clearInterval: (t) => { if (t) t.cleared = true; }, clearTimeout: (t) => { if (t) t.cleared = true; },
    conductor: { listSessions: () => running ? [{ status: 'running' }] : [] }, openTasks: () => [], taskBusyCount, lastActivity: 0, isIdle,
    bus: { publish() {} }, updateWaitingDetail: () => '', checkForUpdates: async () => ({ git: true, behind: 1, error: null, dirty: 0, ahead: 0 }),
    lastUpdateStatus: () => ({ git: true, behind: 1, error: null, dirty: 0, ahead: 0 }), logImprovement() {},
    applyUpdate: () => {
      applyCalls++;
      const p = new Promise((resolve) => { applyRelease = () => resolve(applyResult); });
      applying();
      return p;
    },
    scheduleRelaunch: () => { relaunches++; return true; },
    bus: { publish() {} },
  };
  runInNewContext(src.slice(src.indexOf('let updateInterval ='), src.indexOf('\nfunction serveStatic')) + '\nglobalThis.start = startUpdateChecks;', context);
  context.start();
  const startup = timers.find((t) => t.ms === 3000);
  const enteredApply = new Promise((resolve) => { applying = resolve; });
  const started = startup.fn();
  await enteredApply;
  assert.equal(applyCalls, 1);
  running = 1; // a chat starts while pull + npm install are in flight
  applyRelease();
  await started;
  assert.equal(relaunches, 0, 'no relaunch while busy after apply');
  const busy = timers.find((t) => t.ms === 60_000);
  assert.ok(busy, 'schedules the idle recheck');
  running = 0;
  await busy.fn();
  assert.equal(applyCalls, 1, 'no second pull');
  assert.equal(relaunches, 1, 'relaunches once idle');
});

test('stopped update checks do not pull or relaunch from an in-flight run', async () => {
  const { DEFAULTS } = await import('../../core/config.mjs');
  const src = readFileSync(new URL('../../server/index.mjs', import.meta.url), 'utf8');
  const slice = src.slice(src.indexOf('let updateInterval ='), src.indexOf('\nfunction serveStatic')) + '\nglobalThis.start = startUpdateChecks;';
  const applyResult = { updated: true, from: 'aaa', to: 'bbb', commits: 1, npmInstalled: false, npmError: null, restartNeeded: true };
  const boot = (extra) => {
    const cfg = structuredClone(DEFAULTS), timers = [];
    const timer = (fn, ms) => { const t = { fn, ms, fired: false, cleared: false, unref() { return this; } }; timers.push(t); return t; };
    const context = {
      loadConfig: () => cfg, process: { env: {} }, setInterval: timer, setTimeout: timer,
      clearInterval: (t) => { if (t) t.cleared = true; }, clearTimeout: (t) => { if (t) t.cleared = true; },
      conductor: { listSessions: () => [] }, openTasks: () => [], taskBusyCount, lastActivity: 0, isIdle,
      lastUpdateStatus: () => ({ git: true, behind: 1, error: null, dirty: 0, ahead: 0 }), logImprovement() {},
      bus: { publish() {} },
      ...extra,
    };
    runInNewContext(slice, context);
    return { cfg, timers, context };
  };

  let applyCalls = 0, relaunches = 0, checkRelease, checking;
  const a = boot({
    checkForUpdates: () => {
      const p = new Promise((resolve) => { checkRelease = () => resolve({ git: true, behind: 1, error: null, dirty: 0, ahead: 0 }); });
      checking();
      return p;
    },
    applyUpdate: async () => { applyCalls++; return applyResult; },
    scheduleRelaunch: () => { relaunches++; return true; },
  });
  a.context.start();
  const enteredCheck = new Promise((resolve) => { checking = resolve; });
  const startedCheck = a.timers.find((t) => t.ms === 3000).fn();
  await enteredCheck;
  a.cfg.conductor.autoUpdate = 'off';
  a.context.start({ initial: false });
  checkRelease();
  await startedCheck;
  assert.equal(applyCalls, 0, 'does not pull after stop during check');
  assert.equal(relaunches, 0, 'does not relaunch after stop during check');

  applyCalls = 0; relaunches = 0;
  let applyRelease, applying;
  const b = boot({
    bus: { publish() {} }, updateWaitingDetail: () => '', checkForUpdates: async () => ({ git: true, behind: 1, error: null, dirty: 0, ahead: 0 }),
    applyUpdate: () => {
      applyCalls++;
      const p = new Promise((resolve) => { applyRelease = () => resolve(applyResult); });
      applying();
      return p;
    },
    scheduleRelaunch: () => { relaunches++; return true; },
  });
  b.context.start();
  const enteredApply = new Promise((resolve) => { applying = resolve; });
  const startedApply = b.timers.find((t) => t.ms === 3000).fn();
  await enteredApply;
  b.cfg.conductor.autoUpdate = 'off';
  b.context.start({ initial: false });
  applyRelease();
  await startedApply;
  assert.equal(applyCalls, 1, 'in-flight pull already started');
  assert.equal(relaunches, 0, 'does not relaunch after stop during apply');
});

test('cross-site GET is 403 when sec-fetch-site is present and not same-origin/none', async () => {
  const port = new URL(url).port;
  const status = (headers) => new Promise((resolve, reject) => {
    const req = request(url + '/api/state', { headers }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(await status({ 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await status({ 'sec-fetch-site': 'same-origin' }), 200);
  assert.equal(await status({ 'sec-fetch-site': 'none' }), 200);
  assert.equal(await status({ Host: `127.0.0.1:${port}` }), 200);
  const unc = await fetch(url + '/api/browse?path=' + encodeURIComponent('//host/share'));
  assert.equal(unc.status, 400);
  const uncWin = await fetch(url + '/api/browse?path=' + encodeURIComponent('\\\\host\\share'));
  assert.equal(uncWin.status, 400);
});

test('session mode/effort/model routes and provider ids reject invalid enums with 400', async () => {
  const cwd = tmpDir('enums');
  const s = await post('/api/sessions', { cwd, model: 'sonnet', effort: 'low' });
  const send = (p, body) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await send(`/api/sessions/${s.id}/mode`, { permissionMode: 'bogus' })).status, 400);
  assert.equal((await send(`/api/sessions/${s.id}/effort`, { effort: 'ludicrous' })).status, 400);
  assert.equal((await send(`/api/sessions/${s.id}/model`, { model: 12 })).status, 400);
  assert.equal((await send(`/api/sessions/${s.id}/effort`, { effort: 'high' })).status, 200);
  assert.equal((await send('/api/providers/not-a-vendor/usage', { pct: 10 })).status, 400);
  assert.equal((await send('/api/providers/not-a-vendor/login', {})).status, 400);
  await fetch(url + `/api/sessions/${s.id}`, { method: 'DELETE' });
});

test('POST /api/tasks defaults parallelOverride and overflowApi from the session', async () => {
  const cwd = tmpDir('flags');
  const s = await post('/api/sessions', { cwd, parallelOverride: true, overflowApi: true });
  const t = await post('/api/tasks', { sessionId: s.id, cwd, spec: 'inherit flags' });
  assert.equal(t.parallelOverride, true);
  assert.equal(t.overflowApi, true);
  const off = await post('/api/sessions', { cwd, parallelOverride: false, overflowApi: false });
  const explicit = await post('/api/tasks', { sessionId: off.id, cwd, spec: 'explicit', parallelOverride: true, overflowApi: true });
  assert.equal(explicit.parallelOverride, true);
  assert.equal(explicit.overflowApi, true);
  await post(`/api/tasks/${t.id}/cancel`);
  await post(`/api/tasks/${explicit.id}/cancel`);
});

test('GET /api/scores returns text, the category-level grid, benched cells, and manual eligibility', async () => {
  const sc = await get('/api/scores');
  assert.equal(typeof sc.text, 'string');
  assert.equal(sc.summary, undefined);
  assert.equal(sc.grid.length, CATEGORIES.length);
  assert.ok(sc.grid.every((row) => row.levels.length === ROUTED_MAX_DIFFICULTY));
  assert.ok(Array.isArray(sc.benched));
  assert.ok(Array.isArray(sc.eligibility));
  const archived = await get('/api/scores?archived=1');
  assert.equal(typeof archived.text, 'string');
  assert.deepEqual(archived.grid, []);
  assert.ok(Array.isArray(archived.benched));
  assert.deepEqual(archived.eligibility, []);
});

test('GET /api/scores exposes reliability fields in a measured grid cell', async () => {
  const registry = getModels(), oldModels = registry.models, oldProviders = registry.providers;
  registry.models = [...oldModels, { provider: 'codex', id: 'api-reliability-model', kind: 'agent', efforts: ['low'] }];
  registry.providers = { ...oldProviders, codex: { ...(oldProviders.codex || {}), status: 'ok' } };
  try {
    for (let i = 0; i < 3; i++) {
      const id = `api-reliability-${i}`;
      recordRun({ id, title: id, status: 'done', provider: 'codex', model: 'api-reliability-model', effort: 'low', category: 'search', difficulty: 1, source: 'api-reliability', result: {
        ok: true, turns: 2, toolCalls: 4, toolErrors: 1, thrash: i === 0 ? 1 : 0, timedOut: false, usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1,
      } });
      rateTask(id, 'pass');
    }
    const scores = await get('/api/scores?source=api-reliability&category=search');
    const cell = scores.grid[0].levels[0];
    assert.equal(cell.status, 'pick');
    assert.equal(cell.errorRate, 0); assert.equal(cell.toolErrorRate, 0.25); assert.equal(cell.avgTurns, 2); assert.equal(cell.thrash, 1); assert.equal(cell.timeouts, 0);
  } finally { registry.models = oldModels; registry.providers = oldProviders; }
});

test('B10: score eligibility HTTP route appends the override and exposes its reason', async () => {
  const saved = await post('/api/scores/eligibility', { sel: 'fixture:http-model:low', category: 'design', action: 'block', reason: 'owner HTTP decision' });
  assert.equal(saved.ok, true);
  assert.equal(saved.eligibility.sel, 'fixture:http-model:low');
  const scores = await get('/api/scores?category=design');
  assert.ok(scores.eligibility.some((r) => r.sel === 'fixture:http-model:low' && r.reason === 'owner HTTP decision'));
  assert.match(scores.text, /BLOCK fixture:http-model:low for design: owner HTTP decision/);
});

test('POST /api/ollama/pull is gone', async () => {
  const pull = await fetch(url + '/api/ollama/pull', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(pull.status, 404);
});

test('relogin chains logout and login with ; on POSIX and & on Windows', () => {
  const src = readFileSync(new URL('../../server/index.mjs', import.meta.url), 'utf8');
  assert.match(src, /process\.platform === 'win32' \? '&' : ';'/);
});

test('/mcp/<session> JSON-RPC initialize, tools/list, tools/call', async () => {
  const cwd = tmpDir('mcp');
  const s = await post('/api/sessions', { cwd });
  const rpc = (method, params = {}, id = 1) => fetch(url + `/mcp/${s.id}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  }).then((r) => r.json());
  const src = readFileSync(new URL('../../server/index.mjs', import.meta.url), 'utf8');
  assert.match(src, /maxBlockMs = \(DEFAULT_TOOL_TIMEOUT_SEC - 60\) \* 1000/);
  const init = await rpc('initialize');
  assert.equal(init.result.serverInfo.name, 'conductor');
  const listed = await rpc('tools/list');
  assert.ok(listed.result.tools.some((t) => t.name === 'list_tasks'));
  const called = await rpc('tools/call', { name: 'list_tasks', arguments: {} });
  assert.equal(called.result.isError, false);
  assert.match(called.result.content[0].text, /no tasks yet/);
  const { toolsAsFunctions, conductorToolDefs } = await import('../../core/tools.mjs');
  const fns = toolsAsFunctions(conductorToolDefs({ sessionId: s.id, cwd }));
  assert.ok(fns.some((f) => f.def.name === 'list_tasks' && typeof f.impl === 'function'));
  assert.equal((await fetch(url + '/mcp/no-such-session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })).status, 404);
  await fetch(url + `/api/sessions/${s.id}`, { method: 'DELETE' });
});

test('POST /api/tasks accepts avoidFamilies (normalized)', async () => {
  const cwd = tmpDir('avoid');
  const t = await post('/api/tasks', { cwd, spec: 'review', avoidFamilies: ['Claude', 'grok', 'claude'] });
  assert.deepEqual(t.avoidFamilies, ['claude', 'grok']);
  await post(`/api/tasks/${t.id}/cancel`);
});

test('state includes old open tasks as well as the newest 50 without duplicates', async () => {
  const { createTask, cancelTask } = await import('../../core/tasks.mjs');
  const cwd = tmpDir('state-tasks');
  const old = createTask({ cwd, spec: 'still open' }, { dispatch: false });
  old.createdAt = '2020-01-01T00:00:00.000Z';
  const stale = createTask({ cwd, spec: 'needs a decision' }, { dispatch: false });
  stale.status = 'stale'; stale.createdAt = '2019-01-01T00:00:00.000Z';
  const recent = [];
  for (let i = 0; i < 50; i++) {
    const task = createTask({ cwd, spec: `recent ${i}` }, { dispatch: false });
    cancelTask(task.id);
    recent.push(task.id);
  }
  try {
    const tasks = (await get('/api/state')).tasks;
    assert.equal(tasks.filter((t) => t.id === old.id).length, 1);
    assert.equal(tasks.filter((t) => t.id === stale.id).length, 1, 'stale tasks stay visible even outside the newest 50');
    for (const id of recent) assert.ok(tasks.some((t) => t.id === id));
    assert.equal(new Set(tasks.map((t) => t.id)).size, tasks.length);
    assert.ok(tasks.findIndex((t) => t.id === old.id) < tasks.findIndex((t) => t.id === recent[0]));
  } finally { cancelTask(old.id); cancelTask(stale.id); }
});

test('stale tasks rerun with a cleared crash guard and can be discarded through cancel', async () => {
  const { createTask, getTask } = await import('../../core/tasks.mjs');
  const cwd = tmpDir('stale-routes');
  const stale = createTask({ cwd, spec: 'recover me' }, { dispatch: false });
  stale.status = 'stale'; stale.recoveries = 2; stale.error = 'interrupted by 2 restarts in a row; Re-run or Discard';
  const live = createTask({ cwd, spec: 'not stale' }, { dispatch: false });
  const conflict = await fetch(url + `/api/tasks/${live.id}/rerun`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(conflict.status, 409);
  assert.equal((await fetch(url + '/api/tasks/unknown-rerun/rerun', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);
  const rerun = await post(`/api/tasks/${stale.id}/rerun`);
  assert.equal(rerun.ok, true);
  assert.equal(rerun.task.status, 'queued');
  assert.equal(rerun.task.resume, true);
  assert.equal(rerun.task.recoveries, 0);
  assert.equal(getTask(stale.id).status, 'queued');

  const discard = createTask({ cwd, spec: 'discard me' }, { dispatch: false });
  discard.status = 'stale'; discard.recoveries = 2;
  const canceled = await post(`/api/tasks/${discard.id}/cancel`);
  assert.deepEqual(canceled.canceled, [discard.id]);
  assert.equal(getTask(discard.id).status, 'canceled');
  await post(`/api/tasks/${rerun.task.id}/cancel`);
  await post(`/api/tasks/${live.id}/cancel`);
});

test('R82: a stub response whose write returns false gets closed and unsubscribes', async () => {
  const { bus } = await import('../../core/bus.ts');
  const src = readFileSync(new URL('../../server/index.mjs', import.meta.url), 'utf8');
  let closed = false;
  let writeCount = 0;
  const stubRes = {
    writeHead() {},
    write() {
      writeCount++;
      return false; // backpressure / buffer full
    },
    end() {
      closed = true;
    },
  };
  const stubReq = {
    method: 'GET',
    headers: {},
    on() {},
  };
  const listenersBefore = bus.listenerCount('event');
  const routeStart = src.indexOf("if (m === 'GET' && p === '/api/events') {");
  const routeEnd = src.indexOf("\n  if (seg[1] === 'jobs') {");
  const routeSnippet = src.slice(routeStart, routeEnd);

  const context = {
    m: 'GET',
    p: '/api/events',
    url: new URL('http://127.0.0.1/api/events'),
    req: stubReq,
    res: stubRes,
    BOOT: Date.now(),
    bus,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  };
  runInNewContext(`(() => { ${routeSnippet} })()`, context);

  assert.equal(closed, true, 'res.end() was called when write returned false');
  assert.equal(bus.listenerCount('event'), listenersBefore, 'bus listener was cleaned up');
});

