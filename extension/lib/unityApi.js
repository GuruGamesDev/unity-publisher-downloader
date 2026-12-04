/** Client for the unofficial publisher.unity.com dashboard API (may change without notice). */

import { addDays, toApiTimestamp } from './dates.js';

export const PUBLISHER_ORIGIN = 'https://publisher.unity.com';
export const ENDPOINT = PUBLISHER_ORIGIN + '/publisher-v2-api/dashboard/package';

/** Metric fields, in sheet column order (after date, product_id, product_name). */
export const FIELDS = [
  'sales', 'revenue', 'gross', 'page_views', 'downloads', 'wishlisted',
  'refunds', 'carted', 'quick_looks', 'chargebacks', 'free_obtained',
];

export const DEFAULT_CONCURRENCY = 4;
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 500;

/** The user is not logged in to publisher.unity.com (or the session is not usable). */
export class NotLoggedInError extends Error {
  constructor(message = 'Log in to publisher.unity.com') {
    super(message);
    this.name = 'NotLoggedInError';
    this.code = 'NOT_LOGGED_IN';
  }
}

/** Any other API failure. */
export class ApiError extends Error {
  /** @param {string} message @param {number} [status] */
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.code = 'API_ERROR';
    this.status = status;
  }
}

/** Read the `_csrf` cookie of the publisher portal. @returns {Promise<string|null>} */
export async function getCsrf() {
  const cookie = await chrome.cookies.get({ url: PUBLISHER_ORIGIN, name: '_csrf' });
  return cookie ? cookie.value : null;
}

/** @param {object} metrics one package's metrics @returns {boolean} */
function metricsActive(metrics) {
  return FIELDS.some((f) => (Number(metrics?.[f]) || 0) !== 0);
}

/** True when any package has any non-zero metric (an empty object means no activity). @param {object} data */
export function hasActivity(data) {
  return Object.values(data || {}).some(metricsActive);
}

/**
 * Non-zero (day, package) entries of a response.
 * @param {string} day @param {object} data response keyed by package id
 * @returns {{day:string, pid:string, values:number[]}[]}
 */
export function extractActivity(day, data, { includeZero = false } = {}) {
  return Object.keys(data || {})
    .filter((pid) => includeZero || metricsActive(data[pid]))
    .map((pid) => ({ day, pid, values: FIELDS.map((f) => Number(data[pid][f]) || 0) }));
}

/**
 * Run `fn` over `items` with bounded concurrency; results keep input order.
 * Stops starting new work after the first failure and rejects with it.
 * @template T,R @param {T[]} items @param {number} limit @param {(item:T, i:number)=>Promise<R>} fn @returns {Promise<R[]>}
 */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i], i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Create an API client bound to a CSRF token.
 * @param {{csrf:string, fetchImpl?:typeof fetch, sleep?:(ms:number)=>Promise<void>, concurrency?:number}} opts
 */
export function createClient({
  csrf,
  fetchImpl = (...a) => fetch(...a),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  concurrency = DEFAULT_CONCURRENCY,
}) {
  /** Metrics aggregated over [start, endExclusive). @param {string} start @param {string} endExclusive */
  async function rangeMetrics(start, endExclusive) {
    const body = JSON.stringify({
      start_date: toApiTimestamp(start),
      end_date: toApiTimestamp(endExclusive),
      package_ids: [],
    });
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(ENDPOINT, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-csrf-token': csrf },
          body,
        });
      } catch (err) {
        if (attempt >= MAX_RETRIES) throw new ApiError(`Network error: ${err.message}`);
        await sleep(BASE_DELAY_MS * 2 ** attempt);
        continue;
      }
      if (res.status === 401 || res.status === 403) throw new NotLoggedInError();
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= MAX_RETRIES) throw new ApiError(`API ${res.status} for ${start}`, res.status);
        await sleep(BASE_DELAY_MS * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new ApiError(`API ${res.status} for ${start}`, res.status);
      try {
        return await res.json();
      } catch {
        // A 2xx that is not JSON is the login page served after a redirect.
        throw new NotLoggedInError();
      }
    }
  }

  /** Metrics of one UTC day. @param {string} day */
  const dayMetrics = (day) => rangeMetrics(day, addDays(day, 1));

  /**
   * Fetcher interface shared with the tab fallback.
   * @param {{start:string, endExclusive:string}[]} ranges @returns {Promise<object[]>}
   */
  const fetchRanges = (ranges) => mapLimit(ranges, concurrency, (r) => rangeMetrics(r.start, r.endExclusive));

  return { rangeMetrics, dayMetrics, fetchRanges, close: async () => {} };
}
