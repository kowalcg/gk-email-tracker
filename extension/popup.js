/**
 * popup.js — Extension popup logic for GK Email Tracker.
 */


// ── DOM refs ────────────────────────────────────────────────────────
const serverUrlInput = document.getElementById('serverUrl');
const saveUrlBtn = document.getElementById('saveUrl');
const apiKeyInput = document.getElementById('apiKey');
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const emailList = document.getElementById('emailList');
const refreshBtn = document.getElementById('refreshBtn');
const dashLink = document.getElementById('dashLink');

// ── Init ────────────────────────────────────────────────────────────
async function init() {
  // Load saved server URL
  const result = await chrome.storage.local.get(['serverUrl', 'apiKey']);
  const url = result.serverUrl || '';
  serverUrlInput.value = url;
  apiKeyInput.value = result.apiKey || '';
  dashLink.href = url || 'https://github.com/kowalcg/gk-email-tracker#setup';

  if (!url || !result.apiKey) {
    statusDot.className = 'dot offline';
    statusText.textContent = 'Not set up yet: add your server and key below';
    emailList.innerHTML = '<div class="empty">Set up the tracker first</div>';
    return;
  }
  checkServer(url, result.apiKey);
  loadEmails();
}

// ── Save server URL ─────────────────────────────────────────────────
saveUrlBtn.addEventListener('click', async () => {
  let url = serverUrlInput.value.trim();
  // Strip trailing slash
  url = url.replace(/\/+$/, '');
  if (url && !/^https?:\/\//.test(url)) url = 'https://' + url;
  const key = apiKeyInput.value.trim();

  await chrome.storage.local.set({ serverUrl: url, apiKey: key });
  serverUrlInput.value = url;
  dashLink.href = url;

  if (url && key) { checkServer(url, key); loadEmails(); }
});

// ── Check server status ─────────────────────────────────────────────
async function checkServer(url, key) {
  try {
    const res = await fetch(`${url}/api/emails`, { headers: { 'x-tracker-key': key }, signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      statusDot.className = 'dot online';
      statusText.textContent = 'Connected';
    } else if (res.status === 401) {
      statusDot.className = 'dot offline';
      statusText.textContent = 'Server reached, but the API key is wrong';
    } else {
      throw new Error('bad response');
    }
  } catch {
    statusDot.className = 'dot offline';
    statusText.textContent = 'Cannot reach the server: check the address';
  }
}

// ── Load recent emails ──────────────────────────────────────────────
async function loadEmails() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_RECENT_EMAILS' });

    if (!response.success) {
      emailList.innerHTML = '<div class="empty">Could not reach server</div>';
      return;
    }

    const emails = response.data;

    if (!emails.length) {
      emailList.innerHTML = '<div class="empty">No tracked emails yet</div>';
      return;
    }

    // Show most recent 15
    emailList.innerHTML = emails.slice(0, 15).map(e => `
      <div class="email-item">
        <div class="row">
          <span class="recipient">${esc(e.recipient)}</span>
          <span class="status-badge ${e.open_count > 0 ? 'status-opened' : 'status-pending'}">
            ${e.open_count > 0 ? 'Opened' : 'Pending'}
          </span>
        </div>
        <div class="subject">${esc(e.subject)}</div>
        <div class="stats">
          <span class="opens">${e.open_count} open${e.open_count !== 1 ? 's' : ''}</span>
          <span class="clicks">${e.click_count} click${e.click_count !== 1 ? 's' : ''}</span>
          <span>${fmtDate(e.created_at)}</span>
        </div>
      </div>
    `).join('');

  } catch (err) {
    emailList.innerHTML = '<div class="empty">Error loading emails</div>';
    console.error(err);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────
function esc(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// ── Events ──────────────────────────────────────────────────────────
refreshBtn.addEventListener('click', loadEmails);

// Init on popup open
init();
