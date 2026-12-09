/**
 * background.js — Service worker for the GK Email Tracker extension.
 *
 * Handles communication between content script and the tracking server.
 */

/**
 * Server address + API key come from the popup (chrome.storage.local). There is no default
 * server: each person runs their own (see README).
 */
async function getServerUrl() {
  const result = await chrome.storage.local.get('serverUrl');
  if (!result.serverUrl) throw new Error('Not set up: click the GK Email Tracker icon and add your server');
  return result.serverUrl;
}

async function authHeaders(extra = {}) {
  const { apiKey } = await chrome.storage.local.get('apiKey');
  return { ...extra, 'x-tracker-key': apiKey || '' };
}

/**
 * Create a new tracked email on the server.
 * Returns { id, trackingPixelUrl, clickBaseUrl, ... }
 */
async function createTrackedEmail(recipient, subject, sender, alert, remind) {
  const server = await getServerUrl();
  const res = await fetch(`${server}/api/emails`, {
    method: 'POST',
    headers: await authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ recipient, subject, sender, alert: !!alert,
      ...(remind ? { remind_if: remind.if, remind_days: remind.days } : {}) }),
  });

  if (!res.ok) {
    throw new Error(`Server error: ${res.status}`);
  }

  return res.json();
}

/**
 * Fetch recent tracked emails for the popup.
 */
async function fetchRecentEmails() {
  const server = await getServerUrl();
  const res = await fetch(`${server}/api/emails`, { headers: await authHeaders() });
  if (!res.ok) throw new Error(`Server error: ${res.status}`);
  return res.json();
}

async function markSent(id, meta) {
  const server = await getServerUrl();
  const res = await fetch(`${server}/api/emails/${id}`, {
    method: 'PATCH',
    headers: await authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(meta),
  });
  if (!res.ok) throw new Error(`Server error: ${res.status}`);
  return res.json();
}

async function selfView(id) {
  const server = await getServerUrl();
  await fetch(`${server}/api/emails/${id}/self-view`, { method: 'POST', headers: await authHeaders() }).catch(() => {});
}

async function discardDraft(id) {
  const server = await getServerUrl();
  await fetch(`${server}/api/emails/${id}`, { method: 'DELETE', headers: await authHeaders() }).catch(() => {});
}

// ── Message handler ─────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'CREATE_TRACKED_EMAIL') {
    createTrackedEmail(message.recipient, message.subject, message.sender, message.alert, message.remind)
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true; // keep channel open for async response
  }

  if (message.type === 'MARK_SENT') {
    markSent(message.id, message.meta)
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'SELF_VIEW') {
    selfView(message.id).catch(() => {}).then(() => sendResponse({ success: true }));
    return true;
  }

  if (message.type === 'DISCARD_DRAFT') {
    discardDraft(message.id).catch(() => {}).then(() => sendResponse({ success: true }));
    return true;
  }

  if (message.type === 'GET_STATUS') {
    getServerUrl()
      .then(async server => fetch(`${server}/api/status?ids=${encodeURIComponent(message.ids.join(','))}`, { headers: await authHeaders() }))
      .then(r => { if (!r.ok) throw new Error(`Server error: ${r.status}`); return r.json(); })
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'GET_RECENT_EMAILS') {
    fetchRecentEmails()
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'GET_SERVER_URL') {
    getServerUrl().then(url => sendResponse({ url })).catch(() => sendResponse({ url: null }));
    return true;
  }
});
