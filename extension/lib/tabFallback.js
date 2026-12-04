/**
 * Fallback fetcher: runs the API calls inside an inactive publisher.unity.com tab,
 * so requests are same-origin with the page's own cookies. Used when the service-worker
 * fetch is rejected as unauthenticated although the _csrf cookie exists.
 */

import { ENDPOINT, PUBLISHER_ORIGIN, NotLoggedInError, ApiError, DEFAULT_CONCURRENCY } from './unityApi.js';
import { toApiTimestamp } from './dates.js';

const LOAD_TIMEOUT_MS = 30000;

/**
 * Executed inside the page: must be self-contained (it is serialized).
 * @param {string} endpoint @param {string} csrf @param {{start:string,end:string}[]} ranges timestamps @param {number} concurrency
 * @returns {Promise<{results?:object[], error?:{kind:string,status?:number,message:string}}>}
 */
async function pageFetchLoop(endpoint, csrf, ranges, concurrency) {
  const results = new Array(ranges.length);
  let next = 0;
  let error = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function one(range) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-csrf-token': csrf },
          body: JSON.stringify({ start_date: range.start, end_date: range.end, package_ids: [] }),
        });
      } catch (e) {
        if (attempt >= 3) return { kind: 'API_ERROR', message: 'Network error: ' + e.message };
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (res.status === 401 || res.status === 403) return { kind: 'NOT_LOGGED_IN', status: res.status, message: '' };
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= 3) return { kind: 'API_ERROR', status: res.status, message: 'API ' + res.status };
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (!res.ok) return { kind: 'API_ERROR', status: res.status, message: 'API ' + res.status };
      try {
        results[range.index] = await res.json();
        return null;
      } catch {
        return { kind: 'NOT_LOGGED_IN', message: '' };
      }
    }
  }
  async function worker() {
    while (!error && next < ranges.length) {
      const range = ranges[next++];
      const failure = await one(range);
      if (failure) error = failure;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ranges.length) }, worker));
  return error ? { error } : { results };
}

/** Resolve when the tab finishes loading. @param {number} tabId */
function waitForComplete(tabId) {
  return new Promise((resolve, reject) => {
    const done = (fn, arg) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      fn(arg);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') done(resolve);
    };
    const timer = setTimeout(() => done(reject, new ApiError('Timed out loading publisher.unity.com')), LOAD_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => t.status === 'complete' && done(resolve), () => {});
  });
}

/**
 * Create a tab-based fetcher. The tab opens lazily on first use; always call `close()`.
 * @param {string} csrf
 * @returns {{fetchRanges:(ranges:{start:string,endExclusive:string}[])=>Promise<object[]>, close:()=>Promise<void>}}
 */
export function createTabFetcher(csrf) {
  let tabId = null;

  async function ensureTab() {
    if (tabId !== null) return;
    const tab = await chrome.tabs.create({ url: PUBLISHER_ORIGIN + '/', active: false });
    tabId = tab.id;
    await waitForComplete(tabId);
    const current = await chrome.tabs.get(tabId);
    // Redirected to a login page: the URL is hidden (no host permission) or off-origin.
    if (!current.url || !current.url.startsWith(PUBLISHER_ORIGIN + '/')) throw new NotLoggedInError();
  }

  return {
    async fetchRanges(ranges) {
      await ensureTab();
      const payload = ranges.map((r, index) => ({ index, start: toApiTimestamp(r.start), end: toApiTimestamp(r.endExclusive) }));
      let out;
      try {
        [{ result: out }] = await chrome.scripting.executeScript({
          target: { tabId },
          func: pageFetchLoop,
          args: [ENDPOINT, csrf, payload, DEFAULT_CONCURRENCY],
        });
      } catch {
        throw new NotLoggedInError();
      }
      if (!out) throw new ApiError('No result from publisher.unity.com tab');
      if (out.error) {
        throw out.error.kind === 'NOT_LOGGED_IN' ? new NotLoggedInError() : new ApiError(out.error.message, out.error.status);
      }
      return out.results;
    },
    async close() {
      if (tabId === null) return;
      const id = tabId;
      tabId = null;
      await chrome.tabs.remove(id).catch(() => {});
    },
  };
}
