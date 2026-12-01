// Model registry: what every provider currently offers. Auto-polled, force-refreshable, cached on disk.
// PROVIDERS is imported lazily inside refreshModels() so that vendors.mjs (which needs findModel from here) can import
// this module without the providers/index -> vendors -> models -> providers/index cycle tripping over a TDZ at load.
import { readJson, writeJson, statePath, nowIso } from './paths.ts';
import { bus } from './bus.ts';

const FILE = () => statePath('models.json');
let cache = readJson(FILE(), { updatedAt: null, providers: {}, models: [] });
const inflightByScope = new Map(); // coalesce concurrent refreshes per scope
let refreshGeneration = 0;
const committedByProvider = new Map(); // request order, not completion order, determines freshness
const unavailable = new Map(); // runtime SDK incompatibilities clear on that provider's next successful refresh

export function getModels() { return cache; }

/** Hide a model from lists and picks until its provider is refreshed. */
export function markUnavailable(provider, model, reason) {
  if (!provider || !model) return false;
  const entry = cache.models.find((m) => m.provider === provider && (m.id === model || m.resolved === model));
  const key = `${provider}:${entry?.id || model}`, requestedKey = `${provider}:${model}`;
  if (unavailable.has(key) || unavailable.has(requestedKey)) return false;
  unavailable.set(key, reason || 'unavailable');
  unavailable.set(requestedKey, reason || 'unavailable');
  if (entry) cache.models = cache.models.filter((m) => m !== entry);
  return true;
}

// Sign-in circuit breaker. A worker run that fails sign-in (an expired OAuth session, a revoked key) marks its provider
// signed out, so auto-pick and the bench skip it and the signed-out re-probe sweep (ui.detectMinutes) checks it again.
// The scheduler holds the provider's queue meanwhile and lets ONE task through after each re-probe that says `ok`
// (half-open): an expired login costs one failed task per re-probe, not every queued task (98 in a day, 2026-10-25).
const authTrips = new Map(); // provider -> { probe: the task let through after an ok re-probe }
/** Trip (or re-trip) the breaker. True on the first failure of a trip: log that one, not every task. */
export function noteAuthFailed(provider, reason) {
  const first = !authTrips.has(provider);
  authTrips.set(provider, { probe: null });
  cache.providers = { ...cache.providers, [provider]: { ...cache.providers[provider], status: 'unavailable', loggedIn: false, error: `sign-in failed in a worker run: ${String(reason || '').slice(0, 200)}` } };
  bus.publish('models', { updatedAt: cache.updatedAt, count: cache.models.length });
  return first;
}
/** Hold this provider's queued tasks: tripped, and still signed out or its one probe task is running. */
export function authHeld(provider) {
  const trip = authTrips.get(provider);
  return !!trip && (trip.probe?.status === 'running' || cache.providers[provider]?.status !== 'ok');
}
export const authTripped = () => authTrips.size > 0;
/** A task is dispatched on a tripped provider: it is the probe (held against until it stops running). */
export function authProbeStarted(task) { const trip = authTrips.get(task.provider); if (trip) trip.probe = task; }
/** A run on the provider got past sign-in: the breaker closes. */
export function authClosed(provider) { authTrips.delete(provider); }

const ORDER = ['claude', 'codex'];
const sortModels = (ms) => ms.sort((a, b) => (ORDER.indexOf(a.provider) + 1 || 99) - (ORDER.indexOf(b.provider) + 1 || 99) || a.id.localeCompare(b.id));

/** Re-detect providers and re-list their models. Concurrent calls share one run. */
export function refreshModels({ only = null } = {}) {
  const key = only ? [...only].sort().join(',') : '*';
  if (inflightByScope.has(key)) return inflightByScope.get(key);
  const generation = ++refreshGeneration;
  const inflight = (async () => {
    const { PROVIDERS } = await import('./providers/index.mjs');
    const fresh = {}, lists = {};
    const targets = Object.values(PROVIDERS).filter((p) => !only || only.includes(p.id));
    await Promise.allSettled(targets.map(async (p) => {
      const t0 = Date.now();
      try {
        const det = (await p.detect()) || {};
        // Logged-out subscription providers still list their models (the picker stays useful); only
        // missing installs / missing keys skip the call.
        const usable = det.installed !== false && det.configured !== false;
        const list = usable ? await p.listModels() : [];
        lists[p.id] = list;
        fresh[p.id] = { ...det, status: usable && det.loggedIn !== false ? 'ok' : (det.status || 'unavailable'), count: list.length, error: det.error || null, updatedAt: nowIso(), ms: Date.now() - t0 };
      } catch (e) {
        fresh[p.id] = { ...(cache.providers[p.id] || {}), status: 'error', error: String(e?.message || e), updatedAt: nowIso(), ms: Date.now() - t0 };
      }
    }));
    // A provider result can be superseded while this refresh waits for another provider.
    for (const { id } of targets) {
      if ((committedByProvider.get(id) || 0) > generation) { delete fresh[id]; delete lists[id]; }
      else committedByProvider.set(id, generation);
    }
    for (const id of Object.keys(lists)) for (const key of unavailable.keys()) if (key.startsWith(`${id}:`)) unavailable.delete(key);
    const before = cache;
    const providers = Object.fromEntries(Object.entries({ ...cache.providers, ...fresh }).filter(([id]) => Object.hasOwn(PROVIDERS, id)));
    const models = cache.models.filter((m) => Object.hasOwn(PROVIDERS, m.provider) && !Object.hasOwn(lists, m.provider)).concat(...Object.values(lists));
    cache = { updatedAt: nowIso(), providers, models: sortModels(models) };
    writeJson(FILE(), cache);
    try { const { noteNewModels } = await import('./bench.mjs'); noteNewModels(before, cache); } catch {}
    bus.publish('models', { updatedAt: cache.updatedAt, count: cache.models.length });
    return cache;
  })().finally(() => { inflightByScope.delete(key); });
  inflightByScope.set(key, inflight);
  return inflight;
}

export function findModel(provider, id) {
  return cache.models.find((m) => m.provider === provider && (m.id === id || m.resolved === id)) || null;
}

let timer = null;
export function startModelPolling(minutes) {
  if (timer) clearInterval(timer);
  timer = setInterval(() => refreshModels().catch(() => {}), Math.max(1, minutes) * 60_000);
  timer.unref();
}

export function stopModelPolling() {
  if (timer) { clearInterval(timer); timer = null; }
}

// Model family, whichever provider serves it (antigravity serves several, so the id decides). Reviews use it to keep
// failover off a family already on the review (task option avoidFamilies).
const FAMILIES = [['claude', /^(?:claude|opus|sonnet|haiku|fable)\b/], ['gpt', /^(?:gpt|codex|o\d|astra|luna|sol|terra)\b/], ['grok', /^grok/], ['gemini', /^gemini/], ['deepseek', /^deepseek/]];
const PROVIDER_FAMILY = { claude: 'claude', codex: 'gpt', grok: 'grok', deepseek: 'deepseek' };
export function familyOf(provider, model) {
  const id = String(model || '').toLowerCase().split('/').at(-1);
  if (id && id !== 'default') for (const [f, re] of FAMILIES) if (re.test(id)) return f;
  return PROVIDER_FAMILY[provider] || provider;
}
/** Lowercased, deduped family names; anything else is dropped. */
export const normFamilies = (fs) => [...new Set((Array.isArray(fs) ? fs : []).filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim().toLowerCase()))];
/** recommend() exclude list: every registry selection whose model is in one of `families`. */
export const selsInFamilies = (families, reg = cache) => reg.models.flatMap((m) => [m.id, m.resolved].filter((id) => id && families.includes(familyOf(m.provider, id))).map((id) => `${m.provider}:${id}`));
