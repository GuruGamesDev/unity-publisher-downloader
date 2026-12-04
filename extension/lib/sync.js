/** Sync orchestrator (algorithm: docs/SPEC.md "Sync algorithm"). */

import { addDays, addMonths, eachDay, monthStart, todayLocal, yesterdayUtc } from './dates.js';
import { NotLoggedInError, createClient, extractActivity, getCsrf, hasActivity } from './unityApi.js';
import { createTabFetcher } from './tabFallback.js';
import { createBackend } from './backend.js';
import { resolveNames } from './names.js';

export const STALE_LOCK_MS = 10 * 60 * 1000;
export const REFETCH_DAYS = 14;
export const EMPTY_MONTHS_STOP = 3;
export const FLOOR_MONTH = '2010-01-01';

/** @typedef {{start:string,end:string}} Range */

/**
 * Days to fetch when the sheet already has data: the last 14 days up to `lastDate`
 * are re-fetched (late refunds/revisions), then everything up to `yesterday`.
 * @param {string} lastDate @param {string} yesterday @returns {Range|null} null when nothing to fetch
 */
export function computeRange(lastDate, yesterday) {
  const start = addDays(lastDate, -(REFETCH_DAYS - 1));
  return start > yesterday ? null : { start, end: yesterday };
}

/**
 * First-run discovery: probe months backward from `currentMonth` (first day of a month)
 * and stop after 3 consecutive empty months or at the 2010 floor.
 * @param {(monthStart:string, nextMonthStart:string)=>Promise<boolean>} probe true when the month has activity
 * @param {string} currentMonth @returns {Promise<string|null>} first day of the earliest active month
 */
export async function discoverStart(probe, currentMonth) {
  let earliest = null;
  let empty = 0;
  for (let month = currentMonth; month >= FLOOR_MONTH && empty < EMPTY_MONTHS_STOP; month = addMonths(month, -1)) {
    if (await probe(month, addMonths(month, 1))) {
      earliest = month;
      empty = 0;
    } else {
      empty++;
    }
  }
  return earliest;
}

/** Sheet rows `[date, product_id, name, ...metrics]`. @param {{day:string,pid:string,values:number[]}[]} entries @param {Record<string,string>} names */
export function buildRows(entries, names) {
  return entries.map((e) => [e.day, e.pid, names[e.pid] ?? `#${e.pid}`, ...e.values]);
}

/** Fetch and extract all activity for the sync window. @returns {Promise<{range:Range|null, entries:object[]}>} */
async function collect(fetcher, lastDate, yesterday) {
  let range;
  if (lastDate) {
    range = computeRange(lastDate, yesterday);
  } else {
    const probe = async (from, to) => {
      const endExclusive = to > addDays(yesterday, 1) ? addDays(yesterday, 1) : to;
      const [data] = await fetcher.fetchRanges([{ start: from, endExclusive }]);
      return hasActivity(data);
    };
    const start = await discoverStart(probe, monthStart(yesterday));
    range = start ? { start, end: yesterday } : null;
  }
  if (!range) return { range: null, entries: [] };
  const days = eachDay(range.start, range.end);
  const data = await fetcher.fetchRanges(days.map((d) => ({ start: d, endExclusive: addDays(d, 1) })));
  // Days already in the sheet (re-fetch window) also send all-zero rows, so a value revised
  // down to zero overwrites the stored row; the backend skips zero rows with no existing key.
  return {
    range,
    entries: days.flatMap((d, i) => extractActivity(d, data[i], { includeZero: Boolean(lastDate) && d <= lastDate })),
  };
}

const KEYS = ['webAppUrl', 'token', 'lastSyncDay', 'lastSyncAt', 'lastResult', 'lastError', 'syncInProgressSince', 'spreadsheetId', 'spreadsheetUrl'];

const chromeStore = {
  get: (keys = KEYS) => chrome.storage.local.get(keys),
  set: (obj) => chrome.storage.local.set(obj),
  remove: (keys) => chrome.storage.local.remove(keys),
};

const chromeBadge = {
  /** @param {'none'|'set'|'running'|'error'} state @param {string} [title] */
  async set(state, title = '') {
    const view = {
      none: ['', '#000000'],
      set: ['SET', '#f9ab00'],
      running: ['…', '#1a73e8'],
      error: ['!', '#d93025'],
    }[state];
    await chrome.action.setBadgeText({ text: view[0] });
    await chrome.action.setBadgeBackgroundColor({ color: view[1] });
    await chrome.action.setTitle({ title: title || 'Unity Publisher Sync' });
  },
};

const defaultDeps = {
  store: chromeStore,
  badge: chromeBadge,
  now: () => new Date(),
  createBackend,
  getCsrf,
  createDirectFetcher: (csrf) => createClient({ csrf }),
  createTabFetcher,
  resolveNames,
};

let inflight = null;

/**
 * Run a sync. Concurrent calls share one run.
 * @param {{force?:boolean}} [opts] force bypasses the once-a-day gate
 * @param {Partial<typeof defaultDeps>} [overrides] test seams
 * @returns {Promise<{status:'ok'|'skipped'|'error', reason?:string, inserted?:number, updated?:number, range?:Range|null, error?:{code:string,message:string}}>}
 */
export function runSync({ force = false } = {}, overrides = {}) {
  inflight ??= doSync(force, { ...defaultDeps, ...overrides }).finally(() => {
    inflight = null;
  });
  return inflight;
}

async function doSync(force, d) {
  const state = await d.store.get(KEYS);
  if (!state.webAppUrl || !state.token) {
    await d.badge.set('set', 'Unity Publisher Sync: open the options to configure');
    return { status: 'skipped', reason: 'no-config' };
  }
  const now = d.now();
  if (!force && state.lastSyncDay === todayLocal(now)) return { status: 'skipped', reason: 'already-synced' };
  if (state.syncInProgressSince && now.getTime() - state.syncInProgressSince < STALE_LOCK_MS) {
    return { status: 'skipped', reason: 'busy' };
  }

  await d.store.set({ syncInProgressSince: now.getTime() });
  await d.badge.set('running', 'Unity Publisher Sync: syncing…');
  try {
    const result = await execute(d, state, now);
    await d.store.set({
      lastSyncDay: todayLocal(now),
      lastSyncAt: d.now().getTime(),
      lastResult: { inserted: result.inserted, updated: result.updated, range: result.range },
      lastError: null,
    });
    await d.badge.set('none');
    return { status: 'ok', ...result };
  } catch (err) {
    const error = { code: err.code || 'UNEXPECTED', message: err.message || String(err), at: d.now().getTime() };
    await d.store.set({ lastError: error });
    await d.badge.set('error', err instanceof NotLoggedInError ? 'Log in to publisher.unity.com' : `Sync failed: ${error.message}`);
    return { status: 'error', error };
  } finally {
    await d.store.remove('syncInProgressSince');
  }
}

async function execute(d, state, now) {
  const backend = d.createBackend({ webAppUrl: state.webAppUrl, token: state.token });
  const status = await backend.status();
  await d.store.set({ spreadsheetId: status.spreadsheetId, spreadsheetUrl: status.spreadsheetUrl });

  const csrf = await d.getCsrf();
  if (!csrf) throw new NotLoggedInError();
  const yesterday = yesterdayUtc(now);

  let found;
  try {
    found = await collect(d.createDirectFetcher(csrf), status.lastDate, yesterday);
  } catch (err) {
    if (!(err instanceof NotLoggedInError)) throw err;
    const tab = d.createTabFetcher(csrf);
    try {
      found = await collect(tab, status.lastDate, yesterday);
    } finally {
      await tab.close();
    }
  }

  const ids = [...new Set(found.entries.map((e) => e.pid))];
  const names = ids.length ? await d.resolveNames(ids, { known: status.products }) : {};
  const up = await backend.upsert(buildRows(found.entries, names));
  return { inserted: up.inserted, updated: up.updated, range: found.range };
}

/** Snapshot for the popup/options UI. */
export async function getSyncState(store = chromeStore) {
  const s = await store.get(KEYS);
  return {
    configured: Boolean(s.webAppUrl && s.token),
    running: Boolean(s.syncInProgressSince && Date.now() - s.syncInProgressSince < STALE_LOCK_MS),
    lastSyncDay: s.lastSyncDay || null,
    lastSyncAt: s.lastSyncAt || null,
    lastResult: s.lastResult || null,
    lastError: s.lastError || null,
    spreadsheetUrl: s.spreadsheetUrl || null,
  };
}

/** Whether a tab URL is the configured spreadsheet. @param {string|undefined} url @param {string|undefined} spreadsheetId */
export function isSpreadsheetUrl(url, spreadsheetId) {
  return Boolean(url && spreadsheetId && url.includes(`/spreadsheets/d/${spreadsheetId}`));
}

/** Automatic trigger entry used by background.js for a finished tab load. */
export async function maybeSyncForTab(url, store = chromeStore) {
  if (!url || !url.includes('/spreadsheets/d/')) return null;
  const { spreadsheetId } = await store.get(['spreadsheetId']);
  return isSpreadsheetUrl(url, spreadsheetId) ? runSync({ force: false }) : null;
}
