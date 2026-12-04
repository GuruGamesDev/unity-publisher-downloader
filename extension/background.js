/*
 * Unity Publisher Sync - service worker.
 *
 * Permissions (manifest.json cannot hold comments, so they are justified here):
 *   storage  - keep the Web App URL/token, sync state and the product-name cache (chrome.storage.local).
 *   cookies  - read the publisher.unity.com "_csrf" cookie, required as the x-csrf-token header of the API.
 *   scripting- fallback only: run the API calls inside an inactive publisher.unity.com tab if the
 *              service-worker request is rejected.
 * The "tabs" permission is NOT requested: tab URLs are visible through the host permissions below.
 *
 * Host permissions:
 *   https://publisher.unity.com/*            - the (unofficial) analytics API and the fallback tab.
 *   https://assetstore.unity.com/*           - public product pages, to resolve product names.
 *   https://script.google.com/*              - the user's Apps Script Web App (/exec).
 *   https://script.googleusercontent.com/*   - where Apps Script redirects the Web App response.
 *   https://docs.google.com/spreadsheets/*   - detect when the user opens the sheet (daily auto-sync trigger).
 *
 * No remote code is loaded or evaluated. Data only goes to the user's own Web App.
 * MV3 rule: every listener below is registered synchronously at the top level.
 */

import { getSyncState, maybeSyncForTab, runSync } from './lib/sync.js';

chrome.runtime.onStartup.addListener(() => {
  runSync({ force: false });
});

chrome.runtime.onInstalled.addListener(() => {
  runSync({ force: false });
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete') maybeSyncForTab(tab.url);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'syncNow') {
    runSync({ force: true }).then(sendResponse);
    return true;
  }
  if (message?.type === 'getStatus') {
    getSyncState().then(sendResponse);
    return true;
  }
  return false;
});
