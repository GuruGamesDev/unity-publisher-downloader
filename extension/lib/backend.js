/** Client for the Apps Script Web App (contract: docs/SPEC.md). */

export const CHUNK_SIZE = 2000;

/** Error reported by the Web App or while talking to it. */
export class BackendError extends Error {
  /** @param {string} code e.g. BAD_TOKEN, BAD_RESPONSE, NETWORK @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'BackendError';
    this.code = code;
  }
}

/** Split `items` into arrays of at most `size`. @template T @param {T[]} items @param {number} size @returns {T[][]} */
export function chunk(items, size = CHUNK_SIZE) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * @param {{webAppUrl:string, token:string}} config
 * @param {typeof fetch} [fetchImpl]
 */
export function createBackend({ webAppUrl, token }, fetchImpl = (...a) => fetch(...a)) {
  /** @param {string} url @param {RequestInit} init */
  async function call(url, init) {
    let res;
    try {
      res = await fetchImpl(url, { ...init, redirect: 'follow', credentials: 'omit' });
    } catch (err) {
      throw new BackendError('NETWORK', `Cannot reach the Web App: ${err.message}`);
    }
    let json;
    try {
      json = JSON.parse(await res.text());
    } catch {
      throw new BackendError('BAD_RESPONSE', `Unexpected response (HTTP ${res.status}). Check the Web App URL and that access is set to "Anyone".`);
    }
    if (!json || json.ok !== true) {
      throw new BackendError(json?.error || 'BAD_RESPONSE', json?.message || 'Web App returned an error');
    }
    return json;
  }

  /** @returns {Promise<{lastDate:string|null,rowCount:number,products:Record<string,string>,spreadsheetId:string,spreadsheetUrl:string,apiVersion:number}>} */
  async function status() {
    const url = new URL(webAppUrl);
    url.searchParams.set('token', token);
    url.searchParams.set('action', 'status');
    return call(url.toString(), { method: 'GET' });
  }

  /**
   * Upsert rows in chunks and aggregate the replies.
   * @param {Array<Array<string|number>>} rows @returns {Promise<{inserted:number,updated:number,lastDate:string|null,rowCount:number}>}
   */
  async function upsert(rows) {
    const total = { inserted: 0, updated: 0, lastDate: null, rowCount: 0 };
    for (const part of chunk(rows)) {
      const r = await call(webAppUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ token, action: 'upsert', rows: part }),
      });
      total.inserted += r.inserted || 0;
      total.updated += r.updated || 0;
      total.lastDate = r.lastDate ?? total.lastDate;
      total.rowCount = r.rowCount ?? total.rowCount;
    }
    return total;
  }

  return { status, upsert };
}
