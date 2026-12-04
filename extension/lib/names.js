/** Product name resolution: known names, then cache, then the public Asset Store page. */

import { mapLimit } from './unityApi.js';

export const CACHE_KEY = 'nameCache';
const PAGE_URL = (id) => `https://assetstore.unity.com/packages/slug/${id}`;
const CONCURRENCY = 3;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** @param {string} s @returns {string} */
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * Extract the product name from an Asset Store page: og:title, else <title>,
 * with the " | <Category> | Unity Asset Store" suffix removed.
 * @param {string} html @returns {string|null}
 */
export function parseProductName(html) {
  const og =
    /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']*)["']/i.exec(html) ||
    /<meta[^>]+content=["']([^"']*)["'][^>]*property=["']og:title["']/i.exec(html);
  const title = og ? og[1] : /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1];
  if (!title) return null;
  let name = decodeEntities(title).trim();
  const suffix = /\s*\|\s*Unity Asset Store\s*$/i;
  if (suffix.test(name)) {
    name = name.replace(suffix, '');
    const parts = name.split(/\s+\|\s+/);
    if (parts.length > 1) parts.pop(); // category segment
    name = parts.join(' | ');
  }
  return name.trim() || null;
}

/** Cache backed by chrome.storage.local. */
export const chromeCache = {
  async load() {
    return (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY] || {};
  },
  /** @param {Record<string,string>} cache */
  async save(cache) {
    await chrome.storage.local.set({ [CACHE_KEY]: cache });
  },
};

/**
 * Resolve names for product ids. Never throws; unresolved ids get "#<id>".
 * Names starting with "#" in `known` count as unresolved.
 * @param {string[]} ids
 * @param {{known?:Record<string,string>, cache?:{load():Promise<object>, save(c:object):Promise<void>}, fetchImpl?:typeof fetch}} [opts]
 * @returns {Promise<Record<string,string>>}
 */
export async function resolveNames(ids, { known = {}, cache = chromeCache, fetchImpl = (...a) => fetch(...a) } = {}) {
  const stored = await cache.load();
  const result = {};
  const missing = [];
  for (const id of ids) {
    const name = [known[id], stored[id]].find((n) => n && !n.startsWith('#'));
    if (name) result[id] = name;
    else missing.push(id);
  }
  let fetched = false;
  await mapLimit(missing, CONCURRENCY, async (id) => {
    try {
      const res = await fetchImpl(PAGE_URL(id), { credentials: 'omit', redirect: 'follow' });
      const name = res.ok ? parseProductName(await res.text()) : null;
      if (name) {
        result[id] = name;
        stored[id] = name;
        fetched = true;
      }
    } catch {
      // Network failure: fall back to the placeholder below.
    }
  });
  for (const id of missing) result[id] ??= `#${id}`;
  if (fetched) await cache.save(stored);
  return result;
}
