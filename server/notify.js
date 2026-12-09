/**
 * notify.js — email the sender when a tracked message is first opened (Boomerang-style).
 * Uses Resend. Needs RESEND_API_KEY and NOTIFY_FROM; NOTIFY_TO overrides the recipient.
 */

const _vh = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
const DASHBOARD = (process.env.HOST || (_vh ? `https://${_vh}` : '')).replace(/\/+$/, '');

function esc(s) {
  return String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function describeClient(ua = '') {
  if (/GoogleImageProxy/i.test(ua)) return 'Gmail';
  if (/Outlook|Microsoft Office/i.test(ua)) return 'Outlook';
  if (/iPhone|iPad/i.test(ua)) return 'iPhone / iPad';
  if (/Macintosh/i.test(ua) && /AppleWebKit/.test(ua) && !/Chrome/.test(ua)) return 'Apple Mail';
  if (/Android/i.test(ua)) return 'Android';
  if (/Yahoo/i.test(ua)) return 'Yahoo Mail';
  return 'unknown mail client';
}

// ── Who opened it? ──────────────────────────────────────────────────
// One email carries one pixel, so with several recipients the pixel alone can't say who
// loaded it. But the mail provider leaks: Gmail/Workspace opens arrive via GoogleImageProxy,
// Outlook/M365 via Microsoft's fetcher. If only one recipient's domain is hosted by that
// provider (MX lookup), it's almost certainly them.
const dns = require('dns').promises;
const mxCache = new Map();

async function providerOf(address) {
  const domain = (address.split('@')[1] || '').toLowerCase();
  if (!domain) return 'unknown';
  if (mxCache.has(domain)) return mxCache.get(domain);
  let provider = 'unknown';
  try {
    const mx = (await dns.resolveMx(domain)).map(r => r.exchange.toLowerCase()).join(' ');
    if (/google|googlemail/.test(mx)) provider = 'google';
    else if (/outlook|microsoft/.test(mx)) provider = 'microsoft';
    else if (/icloud|apple/.test(mx)) provider = 'apple';
    else if (/yahoo/.test(mx)) provider = 'yahoo';
    else provider = mx.split(' ')[0].replace(/\.$/, '') || 'unknown';
  } catch { /* no MX: leave unknown */ }
  mxCache.set(domain, provider);
  return provider;
}

function proxyProvider(ua = '') {
  if (/GoogleImageProxy/i.test(ua)) return 'google';
  if (/Outlook|Microsoft Office|OfficeOnline/i.test(ua)) return 'microsoft';
  return null;
}

const PROVIDER_NAME = { google: 'Google mail', microsoft: 'Microsoft 365 / Outlook', apple: 'iCloud Mail', yahoo: 'Yahoo Mail' };

async function whoOpened(recipient, userAgent) {
  const list = String(recipient || '').split(/[,;]/).map(s => s.trim()).filter(Boolean);
  if (list.length <= 1) return { line: list[0] || recipient, likely: null };
  const via = proxyProvider(userAgent);
  const providers = await Promise.all(list.map(providerOf));
  const describe = list.map((r, i) => `${r} (${PROVIDER_NAME[providers[i]] || providers[i]})`).join(', ');
  if (via) {
    const matches = list.filter((_, i) => providers[i] === via);
    if (matches.length === 1) {
      return { likely: matches[0],
        line: `likely ${matches[0]} — the only recipient on ${PROVIDER_NAME[via]}, and this open came through ${PROVIDER_NAME[via]}'s image proxy. Recipients: ${describe}` };
    }
    if (matches.length === 0) {
      return { likely: null, line: `can't tell — the open came through ${PROVIDER_NAME[via]}'s proxy but no recipient is on ${PROVIDER_NAME[via]} (possibly your own Gmail). Recipients: ${describe}` };
    }
    return { likely: null, line: `one of ${matches.join(' or ')} — both are on ${PROVIDER_NAME[via]}, and one email carries one pixel, so it can't say which. To know for sure, send each person their own email. Recipients: ${describe}` };
  }
  // No proxy: the pixel was fetched directly by a mail client. Gmail / Google Workspace always
  // proxies, so a direct open is from a recipient NOT on Google mail.
  const direct = list.filter((_, i) => providers[i] !== 'google');
  if (direct.length === 1) {
    return { likely: direct[0],
      line: `probably ${direct[0]} — this open came straight from a mail client, not through Google's proxy, and ${direct[0]} is the only recipient not on Google mail. Recipients: ${describe}` };
  }
  return { likely: null, line: `can't tell — one email carries one pixel. To know for sure, send each person their own email. Recipients: ${describe}` };
}

async function notifyOpen(email, { ip, userAgent, openCount, who }) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.NOTIFY_FROM;
  const to = process.env.NOTIFY_TO || email.sender;
  if (!key || !from || !to) {
    console.warn('[NOTIFY] skipped — RESEND_API_KEY / NOTIFY_FROM / recipient missing');
    return;
  }
  const client = describeClient(userAgent);
  who = who || await whoOpened(email.recipient, userAgent);
  const when = new Date().toLocaleString('en-CA', { timeZone: 'America/Toronto', dateStyle: 'medium', timeStyle: 'short' });
  const subject = `Opened: "${email.subject}" — ${who.likely ? `likely ${who.likely}` : email.recipient}`;
  const html = `
    <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#111">
      <p>Your tracked email was just opened.</p>
      <table style="border-collapse:collapse;font-size:15px">
        <tr><td style="padding:2px 12px 2px 0;color:#666">Who</td><td><b>${esc(who.line)}</b></td></tr>
        <tr><td style="padding:2px 12px 2px 0;color:#666">To</td><td>${esc(email.recipient)}</td></tr>
        <tr><td style="padding:2px 12px 2px 0;color:#666">Subject</td><td>${esc(email.subject)}</td></tr>
        <tr><td style="padding:2px 12px 2px 0;color:#666">Opened</td><td>${esc(when)} (Toronto)</td></tr>
        <tr><td style="padding:2px 12px 2px 0;color:#666">Client</td><td>${esc(client)}</td></tr>
        <tr><td style="padding:2px 12px 2px 0;color:#666">Opens</td><td>${openCount}</td></tr>
      </table>
      <p style="margin-top:16px"><a href="${DASHBOARD}/" style="color:#2563eb">Open the tracking dashboard</a></p>
      <p style="color:#888;font-size:12px;margin-top:24px">Sent by GK Email Tracker at ${esc(DASHBOARD.replace(/^https?:\/\//, ''))}. Open tracking is best-effort (~60-70% of real opens are detectable).</p>
    </div>`;
  const text = `Your tracked email was just opened.\n\nWho: ${who.line}\nTo: ${email.recipient}\nSubject: ${email.subject}\nOpened: ${when} (Toronto)\nClient: ${client}\nOpens: ${openCount}\n\nDashboard: ${DASHBOARD}/`;

  const ok = await send(to, subject, html, text);
  if (ok) console.log(`[NOTIFY] open alert sent to ${to} for ${email.recipient}`);
}

// ── Shared sender ───────────────────────────────────────────────────
// Returns true when Resend accepted the message. Never throws.
async function send(to, subject, html, text) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.NOTIFY_FROM;
  to = process.env.NOTIFY_TO || to;
  if (!key || !from || !to) {
    console.warn('[NOTIFY] skipped — RESEND_API_KEY / NOTIFY_FROM / recipient missing');
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, html, text }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      console.error('[NOTIFY] Resend error', res.status, (await res.text()).slice(0, 300));
      return false;
    }
    return true;
  } catch (err) {
    console.error('[NOTIFY] Resend failed:', err.message);
    return false;
  }
}

const WRAP = (inner) => `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#111">${inner}
  <p style="margin-top:16px"><a href="${DASHBOARD}/" style="color:#2563eb">Open the tracking dashboard</a></p>
  <p style="color:#888;font-size:12px;margin-top:24px">Sent by GK Email Tracker at ${esc(DASHBOARD.replace(/^https?:\/\//, ''))}.</p></div>`;
const row = (k, v) => `<tr><td style="padding:2px 12px 2px 0;color:#666;vertical-align:top">${esc(k)}</td><td>${v}</td></tr>`;
const torontoTime = (d) => new Date(d).toLocaleString('en-CA', { timeZone: 'America/Toronto', dateStyle: 'medium', timeStyle: 'short' });
const daysAgo = (d) => Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 86400000));

// ── Click alert (bell emails): first click of each link ─────────────
async function notifyClick(email, url, userAgent) {
  const subject = `Clicked: "${email.subject}" — ${email.recipient}`;
  const html = WRAP(`<p>Someone clicked a link in your tracked email. A click is a stronger signal than an open.</p>
    <table style="border-collapse:collapse;font-size:15px">
      ${row('Link', /^https?:\/\//i.test(url) ? `<a href="${esc(url)}">${esc(url.length > 80 ? url.slice(0, 80) + '…' : url)}</a>` : esc(url))}
      ${row('To', esc(email.recipient))}
      ${row('Subject', esc(email.subject))}
      ${row('Clicked', esc(torontoTime(Date.now())) + ' (Toronto)')}
      ${row('Client', esc(describeClient(userAgent)))}
    </table>`);
  const text = `Someone clicked a link in your tracked email.\n\nLink: ${url}\nTo: ${email.recipient}\nSubject: ${email.subject}\nClicked: ${torontoTime(Date.now())} (Toronto)\n\nDashboard: ${DASHBOARD}/`;
  const ok = await send(email.sender, subject, html, text);
  if (ok) console.log(`[NOTIFY] click alert sent to ${email.sender} for ${email.recipient}`);
  return ok;
}

// ── Reminder: no reply / not opened after N days ────────────────────
async function sendReminder(email, kind) {
  const days = daysAgo(email.sent_at);
  const what = kind === 'no_reply' ? 'No reply yet' : 'Not opened yet';
  const why = kind === 'no_reply'
    ? `${esc(email.recipient)} hasn't replied in ${days} day${days === 1 ? '' : 's'}.`
    : `${esc(email.recipient)} hasn't opened it in ${days} day${days === 1 ? '' : 's'}. It may be in spam or buried, so a short follow-up with a new subject line often works better than a bump.`;
  const subject = `${what}: "${email.subject}" — ${email.recipient}`;
  const gmailLink = `https://mail.google.com/mail/u/${encodeURIComponent(email.sender)}/#search/${encodeURIComponent(`in:sent subject:"${email.subject}"`)}`;
  const html = WRAP(`<p><b>Reminder:</b> ${why}</p>
    <table style="border-collapse:collapse;font-size:15px">
      ${row('To', esc(email.recipient))}
      ${row('Subject', esc(email.subject))}
      ${row('Sent', esc(torontoTime(email.sent_at)) + ' (Toronto)')}
    </table>
    <p><a href="${gmailLink}" style="color:#2563eb">Find it in Gmail</a></p>`);
  const text = `Reminder: ${kind === 'no_reply' ? `no reply from ${email.recipient} in ${days} days` : `${email.recipient} hasn't opened it in ${days} days`}.\n\nSubject: ${email.subject}\nSent: ${torontoTime(email.sent_at)} (Toronto)\n\nFind it in Gmail: ${gmailLink}`;
  const ok = await send(email.sender, subject, html, text);
  if (ok) console.log(`[NOTIFY] ${kind} reminder sent to ${email.sender} for ${email.recipient}`);
  return ok;
}

// ── Daily digest: one email per sender, only when there's something to say ──
function buildDigest(sender, rows, now = Date.now()) {
  const active = rows.filter(r => r.opens_24h > 0 || r.clicks_24h > 0);
  const notOpened = rows.filter(r => r.opens_total === 0 && now - new Date(r.sent_at).getTime() > 3 * 86400000
    && now - new Date(r.sent_at).getTime() < 14 * 86400000);
  const noReply = rows.filter(r => r.remind_if === 'no_reply' && !r.replied_at
    && now - new Date(r.sent_at).getTime() > (r.remind_days || 3) * 86400000);
  const replied = rows.filter(r => r.replied_at && now - new Date(r.replied_at).getTime() < 86400000);
  if (!active.length && !notOpened.length && !noReply.length && !replied.length) return null;

  const li = (r, extra) => `<li style="margin:4px 0"><b>${esc(r.recipient)}</b> — ${esc(r.subject)}<br><span style="color:#666;font-size:13px">${extra}</span></li>`;
  const tl = (r, extra) => `- ${r.recipient} — ${r.subject} (${extra})`;
  const sections = [];
  const textParts = [];
  const add = (title, list, fmt) => {
    if (!list.length) return;
    sections.push(`<h3 style="font-size:15px;margin:18px 0 6px">${esc(title)} (${list.length})</h3><ul style="padding-left:18px;margin:0">${list.map(r => li(r, fmt(r))).join('')}</ul>`);
    textParts.push(`${title} (${list.length})\n${list.map(r => tl(r, fmt(r))).join('\n')}`);
  };
  add('Opened or clicked in the last 24 hours', active, r =>
    `${r.opens_24h} open${r.opens_24h === 1 ? '' : 's'}${r.clicks_24h ? `, ${r.clicks_24h} click${r.clicks_24h === 1 ? '' : 's'}` : ''} · sent ${daysAgo(r.sent_at)}d ago`);
  add('Replied', replied, r => `replied ${torontoTime(r.replied_at)}`);
  add('Waiting for a reply', noReply, r => `sent ${daysAgo(r.sent_at)} days ago · ${r.opens_total ? `opened ${r.opens_total}x` : 'not opened'}`);
  add('Not opened after 3+ days', notOpened, r => `sent ${daysAgo(r.sent_at)} days ago`);

  const day = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/Toronto', weekday: 'short', month: 'short', day: 'numeric' });
  const counts = [active.length && `${active.length} active`, replied.length && `${replied.length} replied`,
    noReply.length && `${noReply.length} waiting`].filter(Boolean).join(', ');
  return {
    subject: `Email tracker — ${day}${counts ? ': ' + counts : ''}`,
    html: WRAP(`<p>Your tracked emails, ${esc(day)}.</p>${sections.join('')}`),
    text: `Your tracked emails, ${day}.\n\n${textParts.join('\n\n')}\n\nDashboard: ${DASHBOARD}/`,
  };
}

async function sendDigest(sender, rows) {
  const d = buildDigest(sender, rows);
  if (!d) return false;
  const ok = await send(sender, d.subject, d.html, d.text);
  if (ok) console.log(`[NOTIFY] digest sent to ${sender}`);
  return ok;
}

module.exports = { notifyOpen, whoOpened, notifyClick, sendReminder, sendDigest, buildDigest };
