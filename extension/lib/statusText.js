/** Human-readable status for the popup and options page. */

/**
 * @param {Awaited<ReturnType<import('./sync.js').getSyncState>>} s
 * @returns {{text:string, isError:boolean}}
 */
export function describeStatus(s) {
  if (!s.configured) return { text: 'Not configured. Open the options to set the Web App URL and token.', isError: false };
  if (s.running) return { text: 'Syncing…', isError: false };
  if (s.lastError && (!s.lastSyncAt || s.lastError.at >= s.lastSyncAt)) {
    return { text: `Last sync failed: ${s.lastError.message}`, isError: true };
  }
  if (!s.lastSyncAt) return { text: 'No sync yet.', isError: false };
  const when = new Date(s.lastSyncAt).toLocaleString();
  const r = s.lastResult;
  const detail = r ? ` (${r.inserted} new, ${r.updated} updated${r.range ? `, ${r.range.start} to ${r.range.end}` : ''})` : '';
  return { text: `Last sync: ${when}${detail}`, isError: false };
}
