import { describeStatus } from './lib/statusText.js';

const statusEl = document.getElementById('status');
const syncBtn = document.getElementById('sync');

async function refresh() {
  const { text, isError } = describeStatus(await chrome.runtime.sendMessage({ type: 'getStatus' }));
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}

syncBtn.addEventListener('click', async () => {
  syncBtn.disabled = true;
  statusEl.textContent = 'Syncing…';
  await chrome.runtime.sendMessage({ type: 'syncNow' });
  syncBtn.disabled = false;
  await refresh();
});

document.getElementById('options').addEventListener('click', () => chrome.runtime.openOptionsPage());

refresh();
