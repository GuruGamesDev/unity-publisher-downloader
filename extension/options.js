import { createBackend } from './lib/backend.js';
import { describeStatus } from './lib/statusText.js';

const $ = (id) => document.getElementById(id);
const WEB_APP_RE = /^https:\/\/script\.google\.com\/.+\/exec$/;

/** Show a message under the buttons. @param {string} text @param {'ok'|'error'|''} kind */
function say(text, kind = '') {
  const el = $('testResult');
  el.textContent = text;
  el.className = 'status ' + kind;
}

/** Persist the form; changing the target resets the daily gate so the next sync runs. @returns {Promise<{webAppUrl:string, token:string}|null>} */
async function saveConfig() {
  const webAppUrl = $('url').value.trim();
  const token = $('token').value.trim();
  if (!WEB_APP_RE.test(webAppUrl)) return say('The Web App URL must look like https://script.google.com/.../exec', 'error'), null;
  if (!token) return say('Enter the token.', 'error'), null;
  const old = await chrome.storage.local.get(['webAppUrl', 'token']);
  if (old.webAppUrl !== webAppUrl || old.token !== token) {
    await chrome.storage.local.remove(['lastSyncDay', 'spreadsheetId', 'spreadsheetUrl']);
  }
  await chrome.storage.local.set({ webAppUrl, token });
  return { webAppUrl, token };
}

async function renderStatus() {
  const s = await chrome.runtime.sendMessage({ type: 'getStatus' });
  $('lastSync').textContent = s.lastSyncAt ? new Date(s.lastSyncAt).toLocaleString() : '-';
  const r = s.lastResult;
  $('lastResult').textContent = r ? `${r.inserted} new, ${r.updated} updated${r.range ? `, ${r.range.start} to ${r.range.end}` : ', nothing to fetch'}` : '-';
  const err = s.lastError;
  $('lastError').textContent = err ? `${err.code}: ${err.message} (${new Date(err.at).toLocaleString()})` : '-';
  $('lastError').classList.toggle('error', Boolean(err));
  const sheet = $('sheet');
  sheet.textContent = '';
  if (s.spreadsheetUrl) {
    const a = Object.assign(document.createElement('a'), { href: s.spreadsheetUrl, textContent: 'Open sheet', target: '_blank', rel: 'noopener' });
    sheet.append(a);
  } else sheet.textContent = '-';
}

$('toggle').addEventListener('click', () => {
  const hidden = $('token').type === 'password';
  $('token').type = hidden ? 'text' : 'password';
  $('toggle').textContent = hidden ? 'Hide' : 'Show';
});

$('test').addEventListener('click', async () => {
  const config = await saveConfig();
  if (!config) return;
  say('Testing…');
  try {
    const st = await createBackend(config).status();
    await chrome.storage.local.set({ spreadsheetId: st.spreadsheetId, spreadsheetUrl: st.spreadsheetUrl });
    say(`Connected. Last date: ${st.lastDate ?? 'none yet'}, rows: ${st.rowCount}.`, 'ok');
  } catch (err) {
    say(`${err.code || 'ERROR'}: ${err.message}`, 'error');
  }
  await renderStatus();
});

$('sync').addEventListener('click', async () => {
  if (!(await saveConfig())) return;
  $('sync').disabled = true;
  say('Syncing…');
  const res = await chrome.runtime.sendMessage({ type: 'syncNow' });
  $('sync').disabled = false;
  if (res.status === 'error') say(`${res.error.code}: ${res.error.message}`, 'error');
  else if (res.status === 'skipped') say(res.reason === 'busy' ? 'A sync is already running.' : 'Nothing to do.');
  else say(describeStatus(await chrome.runtime.sendMessage({ type: 'getStatus' })).text, 'ok');
  await renderStatus();
});

(async () => {
  const { webAppUrl, token } = await chrome.storage.local.get(['webAppUrl', 'token']);
  $('url').value = webAppUrl || '';
  $('token').value = token || '';
  await renderStatus();
})();
