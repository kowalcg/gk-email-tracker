/**
 * index.js — Email tracking server for GK Email Tracker (Greg Kowalczyk).
 *
 * Endpoints:
 *   GET  /                       Dashboard UI
 *   GET  /track/:id.png          Tracking pixel (records an open)
 *   GET  /click/:id              Click redirect (records a click)
 *   POST /api/emails              Create a new tracked email
 *   GET  /api/emails              List all tracked emails with stats
 *   GET  /api/emails/:id          Get details for one email
 *   GET  /api/emails/:id/opens    Opens for one email
 *   GET  /api/emails/:id/clicks   Clicks for one email
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const db = require('./database');
const { notifyOpen, whoOpened, notifyClick, sendReminder, sendDigest } = require('./notify');

const app = express();

// ── Config ──────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
// Public base URL used inside sent emails. On Vercel, set HOST to the custom domain.
// Opens from the sender's own IP within this window after sending are ignored (compose preload)
const SELF_VIEW_GRACE_MS = 10 * 60 * 1000;
// Gmail renders the just-sent message in the open thread and fetches the pixel through its
// image proxy within seconds of Send. Nothing in that window can be a recipient yet.
const SEND_SETTLE_MS = 60 * 1000;
// The extension pings /self-view whenever the sender's own Gmail displays a tracked message;
// pixel hits around that ping are the sender, not the recipient.
const SELF_VIEW_WINDOW_MS = 20 * 1000;
const VERCEL_HOST = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
const HOST = (process.env.HOST || (VERCEL_HOST ? `https://${VERCEL_HOST}` : `http://localhost:${PORT}`)).replace(/\/+$/, '');

// ── API key ─────────────────────────────────────────────────────────
// Everything under /api (except /api/health and the cron/worker routes, which have their own
// secrets) needs TRACKER_API_KEY: it lists who you emailed. Without the env var the API stays
// closed. The pixel and click redirect stay public: recipients' mail clients load them.
function requireKey(req, res, next) {
  const want = process.env.TRACKER_API_KEY;
  if (!want) return res.status(503).json({ error: 'TRACKER_API_KEY is not set on the server' });
  const got = String(req.headers['x-tracker-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  const ok = got.length === want.length && require('crypto').timingSafeEqual(Buffer.from(got), Buffer.from(want));
  if (!ok) return res.status(401).json({ error: 'unauthorized' });
  next();
}

// ── Middleware ───────────────────────────────────────────────────────
app.use(cors());
app.use(express.json());

// Serve static files (dashboard)
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));

// ── Load the 1×1 transparent PNG into memory ────────────────────────
// Minimal valid 1×1 transparent PNG (67 bytes), kept in memory
const pixelBuffer = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
  '0000000a49444154789c6260000000020001e221bc330000000049454e44ae426082',
  'hex'
);

// ── Helper: extract client IP ───────────────────────────────────────
function getClientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.socket.remoteAddress
    || 'unknown';
}

// ── Routes: Tracking ────────────────────────────────────────────────

// Tracking pixel — loaded when the recipient opens the email
app.get('/track/:id.png', async (req, res) => {
  const emailId = req.params.id;
  const ip = getClientIp(req);
  const ua = req.headers['user-agent'] || '';

  try {
    // Only record if the email exists
    const email = await db.getEmail(emailId);
    if (email) {
      // The sender's own browser loads the pixel while composing / right after sending.
      // Ignore hits from the sender's IP for a grace window; real recipient opens arrive
      // via mail-client proxies (Gmail, Apple Mail, Outlook) from other addresses.
      const sentAt = email.sent_at ? new Date(email.sent_at).getTime() : null;
      const ageMs = sentAt ? Date.now() - sentAt : -1;
      const selfView = email.sender_ip && email.sender_ip === ip && ageMs < SELF_VIEW_GRACE_MS;
      const lastSelfView = email.last_self_view ? new Date(email.last_self_view).getTime() : null;
      const nearSelfView = lastSelfView && Math.abs(Date.now() - lastSelfView) < SELF_VIEW_WINDOW_MS;
      if (!sentAt) {
        // Draft preview in the compose window — not sent yet
        console.log(`[OPEN-IGNORED draft] ${emailId}  (${ip})`);
      } else if (ageMs < SEND_SETTLE_MS) {
        // Gmail showing the sender their own sent message (via GoogleImageProxy) right after Send
        console.log(`[OPEN-IGNORED send-render] ${email.recipient} — ${email.subject}  (${ip}, +${Math.round(ageMs / 1000)}s)`);
      } else if (selfView || nearSelfView) {
        console.log(`[OPEN-IGNORED self] ${email.recipient} — ${email.subject}  (${ip})`);
      } else {
        const who = await whoOpened(email.recipient, ua);
        const openId = await db.recordOpen(emailId, ip, ua, who.likely);
        console.log(`[OPEN] ${email.recipient} — ${email.subject}  (${ip}, ${who.likely || 'unattributed'})`);
        // Bell emails: one alert per person (first open by each recipient we can identify),
        // or one alert per email when the opener can't be pinned down.
        if (email.alert && await db.shouldAlert(emailId, openId, who.likely)) {
          await db.markAlerted(openId);
          const openCount = await db.countOpens(emailId);
          await notifyOpen(email, { ip, userAgent: ua, openCount, who }).catch(err => console.error('[NOTIFY] failed:', err.message));
        }
      }
    }
  } catch (err) {
    console.error('Error recording open:', err.message);
  }

  // Always return the pixel (even if the ID is unknown)
  res.set({
    'Content-Type': 'image/png',
    'Content-Length': pixelBuffer.length,
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
  });
  res.end(pixelBuffer);
});

// Click tracker — logs the click, then redirects to the real URL
// Links are followed only if they were in the email when it was sent (the extension sends that
// list at send time), so /click/ can't be used as an open redirect or to fake click alerts.
// Emails sent before the allowlist existed (LEGACY_LINKS_BEFORE) keep plain http(s) redirects.
const LEGACY_LINKS_BEFORE = Date.parse('2026-12-10T00:00:00Z');

function httpUrl(u) {
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; }
}

function cleanLinks(list) {
  if (!Array.isArray(list)) return null;
  return [...new Set(list.map(String).filter(u => u.length <= 2048 && httpUrl(u)))].slice(0, 200);
}

const escHtml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function leavingPage(res, url) {
  res.status(200).type('html').set('Cache-Control', 'no-store').send(`<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Leaving</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 20px;color:#111">
<h1 style="font-size:20px">This link goes to another website</h1>
<p style="word-break:break-all;background:#f3f4f6;padding:12px;border-radius:8px">${escHtml(url)}</p>
<p>Only continue if you trust it.</p><p><a href="${escHtml(url)}" rel="noopener noreferrer nofollow">Continue →</a></p></body></html>`);
}

app.get('/click/:id', async (req, res) => {
  const emailId = req.params.id;
  const targetUrl = httpUrl(String(req.query.url || ''));
  if (!targetUrl) return res.status(400).send('Invalid link');

  let email;
  try { email = await db.getEmail(emailId); } catch (err) { console.error('Error loading email for click:', err.message); }
  if (!email) return leavingPage(res, targetUrl);

  const links = Array.isArray(email.links) ? email.links.map(httpUrl) : null;
  const created = new Date(email.created_at).getTime();
  const allowed = links ? links.includes(targetUrl) : created < LEGACY_LINKS_BEFORE;
  if (!allowed) return leavingPage(res, targetUrl);

  const ip = getClientIp(req);
  const ua = req.headers['user-agent'] || '';
  try {
    const click = await db.recordClickReturningFirst(emailId, targetUrl, ip, ua);
    console.log(`[CLICK] ${email.recipient} → ${targetUrl}${click.first ? ' (first)' : ''}`);
    // Bell emails: alert on the first click of each link (not on the sender's own test clicks)
    const sentAt = email.sent_at ? new Date(email.sent_at).getTime() : null;
    const ownClick = email.sender_ip && email.sender_ip === ip && sentAt && Date.now() - sentAt < SELF_VIEW_GRACE_MS;
    if (email.alert && click.first && sentAt && !ownClick) {
      if (await notifyClick(email, targetUrl, ua)) await db.markClickAlerted(click.id);
    }
  } catch (err) {
    console.error('Error recording click:', err.message);
  }

  res.redirect(302, targetUrl);
});

// ── Routes: REST API ────────────────────────────────────────────────

// Create a new tracked email
app.post('/api/emails', requireKey, async (req, res) => {
  // Created when compose opens; recipient/subject are usually unknown until send (see PATCH)
  const { recipient, subject, sender, alert } = req.body || {};
  const id = uuidv4();
  const email = await db.createEmail(id, recipient || '', subject || '(no subject)', sender || '', getClientIp(req), alert === true, parseRemind(req.body));

  // Return the tracking assets the extension/client needs to embed
  const trackingPixelUrl = `${HOST}/track/${id}.png`;
  const clickBaseUrl = `${HOST}/click/${id}?url=`;

  res.status(201).json({
    ...email,
    trackingPixelUrl,
    clickBaseUrl,
  });
});

// Mark as sent with final metadata (called by the extension when Send is pressed)
app.patch('/api/emails/:id', requireKey, async (req, res) => {
  const { recipient, subject, sender, alert } = req.body || {};
  const email = await db.markSent(req.params.id, { recipient, subject, sender, alert: alert === true, senderIp: getClientIp(req), remind: parseRemind(req.body), links: cleanLinks(req.body?.links) });
  if (!email) return res.status(404).json({ error: 'Not found' });
  console.log(`[SENT] ${email.sender} -> ${email.recipient} — ${email.subject}${email.alert ? ' (alert)' : ''}${email.remind_if ? ` (remind ${email.remind_if} ${email.remind_days}d)` : ''}`);
  res.json(email);
});

// Discard a never-sent draft record
// The sender's own Gmail is displaying this message (extension ping). Discard pixel hits
// that arrived just before, and ignore the ones about to arrive via Google's image proxy.
app.post('/api/emails/:id/self-view', requireKey, async (req, res) => {
  try {
    const removed = await db.markSelfView(req.params.id, SELF_VIEW_WINDOW_MS);
    if (removed) console.log(`[SELF-VIEW] ${req.params.id} — dropped ${removed} open(s)`);
    res.json({ success: true, removed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/emails/:id', requireKey, async (req, res) => {
  const ok = await db.deleteUnsent(req.params.id);
  res.json({ deleted: ok });
});

// List all tracked emails with open/click counts
app.get('/api/emails', requireKey, async (_req, res) => {
  const emails = await db.getAllEmails();
  res.json(emails);
});

// Get one tracked email
app.get('/api/emails/:id', requireKey, async (req, res) => {
  const email = await db.getEmail(req.params.id);
  if (!email) return res.status(404).json({ error: 'Not found' });
  res.json(email);
});

// Opens for a specific email
app.get('/api/emails/:id/opens', requireKey, async (req, res) => {
  const opens = await db.getOpensForEmail(req.params.id);
  res.json(opens);
});

// Clicks for a specific email
app.get('/api/emails/:id/clicks', requireKey, async (req, res) => {
  const clicks = await db.getClicksForEmail(req.params.id);
  res.json(clicks);
});


// ── v1.6: status, health, reminders, digest ─────────────────────────

// Reminder choice from the extension: { remind_if: 'no_reply'|'not_opened', remind_days: 1..30 }
function parseRemind(body = {}) {
  const kind = ['no_reply', 'not_opened'].includes(body.remind_if) ? body.remind_if : null;
  const days = Math.min(30, Math.max(1, parseInt(body.remind_days, 10) || 3));
  return kind ? { if: kind, days } : {};
}

// Secrets: CRON_SECRET (Vercel Cron sends it as a Bearer token) and TRACKER_WORKER_KEY (Mac reply checker)
function authorized(req, envName) {
  const want = process.env[envName];
  if (!want) return false;
  const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers['x-tracker-key'] || '';
  return got.length === want.length && require('crypto').timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

// Health check (Helm polls this daily). 200 + ok:true when the database answers.
app.get('/api/health', async (_req, res) => {
  try {
    const h = await db.health();
    res.set('Cache-Control', 'no-store').json({ ok: true, db: 'ok', alerts_configured: !!(process.env.RESEND_API_KEY && process.env.NOTIFY_FROM), ...h });
  } catch (err) {
    res.status(503).json({ ok: false, db: 'error', error: err.message });
  }
});

// Status for the Gmail badge: /api/status?ids=a,b,c
app.get('/api/status', requireKey, async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(s => s.trim()).filter(s => /^[0-9a-f-]{36}$/i.test(s)).slice(0, 50);
  if (!ids.length) return res.json([]);
  try {
    res.set('Cache-Control', 'no-store').json(await db.getStatus(ids));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Mac worker: emails waiting on a reply (it checks Gmail, which the server can't see)
app.get('/api/worker/no-reply', async (req, res) => {
  if (!authorized(req, 'TRACKER_WORKER_KEY')) return res.status(401).json({ error: 'unauthorized' });
  res.json(await db.pendingNoReply());
});

// Mac worker reports what it found; if no reply and the reminder is due, the server sends it
app.post('/api/worker/no-reply/:id', async (req, res) => {
  if (!authorized(req, 'TRACKER_WORKER_KEY')) return res.status(401).json({ error: 'unauthorized' });
  const { replied, replied_at, note } = req.body || {};
  const email = await db.markReplyCheck(req.params.id, { replied: replied === true, repliedAt: replied_at, note });
  if (!email) return res.status(404).json({ error: 'Not found' });
  let reminded = false;
  const due = !email.replied_at && !email.remind_sent_at
    && Date.now() - new Date(email.sent_at).getTime() > (email.remind_days || 3) * 86400000;
  if (due && replied === false) {
    const claimed = await db.claimReminder(email.id);
    if (claimed) {
      reminded = await sendReminder(claimed, 'no_reply');
      if (!reminded) await db.releaseReminder(email.id);   // retry next run
    }
  }
  res.json({ success: true, replied: !!email.replied_at, reminded });
});

// Daily job (Vercel Cron, 12:00 UTC = 7 AM Toronto): "not opened" reminders, then the digest
app.get('/api/cron/daily', async (req, res) => {
  if (!authorized(req, 'CRON_SECRET')) return res.status(401).json({ error: 'unauthorized' });
  const out = { not_opened_reminders: 0, digests: 0, errors: [] };
  try {
    for (const e of await db.dueNotOpened()) {
      const claimed = await db.claimReminder(e.id);
      if (!claimed) continue;
      if (await sendReminder(claimed, 'not_opened')) out.not_opened_reminders++;
      else { await db.releaseReminder(e.id); out.errors.push(`reminder ${e.id}`); }
    }
    const bySender = new Map();
    for (const r of await db.digestRows()) {
      const key = r.sender.toLowerCase();
      if (!bySender.has(key)) bySender.set(key, []);
      bySender.get(key).push(r);
    }
    if (req.query.digest !== '0') {
      for (const [sender, rows] of bySender) {
        if (await sendDigest(sender, rows)) out.digests++;
      }
    }
  } catch (err) {
    out.errors.push(err.message);
  }
  console.log('[CRON daily]', JSON.stringify(out));
  res.status(out.errors.length ? 500 : 200).json(out);
});

// ── Start ───────────────────────────────────────────────────────────
module.exports = app;

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n  Email Tracker running at ${HOST}`);
    console.log(`  Dashboard:  ${HOST}/`);
    console.log(`  API:        ${HOST}/api/emails\n`);
  });
}
