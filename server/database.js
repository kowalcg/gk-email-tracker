/**
 * database.js — Postgres (Neon) query helpers for email tracking.
 * Connection string comes from DATABASE_URL (Vercel env / ~/.secrets locally).
 */

const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set (Vercel → Storage → connect a Neon database, then redeploy)');
}
try {
  const u = new URL(process.env.DATABASE_URL);
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error();
} catch {
  throw new Error('DATABASE_URL is not a valid postgres:// connection string');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: true },
  max: 3,
  // Neon suspends idle compute and drops idle sockets; a serverless instance that sits warm
  // between pixel hits would otherwise reuse a dead socket (ECONNRESET) and lose the open.
  idleTimeoutMillis: 5000,
  connectionTimeoutMillis: 15000,
  keepAlive: true,
});
// An idle client dying must not crash the function (was "Unhandled Rejection: ECONNRESET").
pool.on('error', (err) => console.warn('[DB] idle client error:', err.message));

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS tracked_emails (
    id          TEXT PRIMARY KEY,
    sender      TEXT NOT NULL DEFAULT '',
    recipient   TEXT NOT NULL,
    subject     TEXT NOT NULL DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS opens (
    id          SERIAL PRIMARY KEY,
    email_id    TEXT NOT NULL REFERENCES tracked_emails(id),
    opened_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    ip          TEXT,
    user_agent  TEXT
  );
  CREATE TABLE IF NOT EXISTS clicks (
    id          SERIAL PRIMARY KEY,
    email_id    TEXT NOT NULL REFERENCES tracked_emails(id),
    url         TEXT NOT NULL,
    clicked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    ip          TEXT,
    user_agent  TEXT
  );
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS sender_ip TEXT;
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS alert BOOLEAN NOT NULL DEFAULT false;
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS last_self_view TIMESTAMPTZ;
  ALTER TABLE opens ADD COLUMN IF NOT EXISTS attributed_to TEXT;
  ALTER TABLE opens ADD COLUMN IF NOT EXISTS alerted BOOLEAN NOT NULL DEFAULT false;
  CREATE INDEX IF NOT EXISTS opens_email_idx  ON opens(email_id);
  CREATE INDEX IF NOT EXISTS clicks_email_idx ON clicks(email_id);
  -- v1.6: reminders (Boomerang "remind me if no reply / not opened"), reply status, click alerts
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS remind_if TEXT;          -- 'no_reply' | 'not_opened'
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS remind_days INT;
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS remind_sent_at TIMESTAMPTZ;
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS replied_at TIMESTAMPTZ;
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS links JSONB;               -- links rewritten in the email (click allowlist)
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS reply_checked_at TIMESTAMPTZ;
  ALTER TABLE tracked_emails ADD COLUMN IF NOT EXISTS reply_check_note TEXT;
  ALTER TABLE clicks ADD COLUMN IF NOT EXISTS alerted BOOLEAN NOT NULL DEFAULT false;
`;

const TRANSIENT = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|socket disconnected|Connection terminated|timeout exceeded|terminating connection|Client has encountered a connection error/i;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Run a query, retrying connection drops (Neon waking from suspend) up to 3 times.
async function run(text, params) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await pool.query(text, params);
    } catch (err) {
      if (attempt >= 4 || !TRANSIENT.test(err.message || '')) throw err;
      console.warn(`[DB] retry ${attempt} after: ${err.message}`);
      await sleep(400 * attempt);
    }
  }
}

// Schema setup (idempotent). Lazy, and reset on failure: a failed setup during a cold start
// used to poison the instance so every later request failed until it was recycled.
let ready = null;
function ensureSchema() {
  if (!ready) ready = run(SCHEMA_SQL).catch(err => { ready = null; throw err; });
  return ready;
}

async function q(text, params) {
  await ensureSchema();
  const { rows } = await run(text, params);
  return rows;
}

module.exports = {
  async createEmail(id, recipient, subject, sender = '', senderIp = null, alert = false, remind = {}) {
    await q('INSERT INTO tracked_emails (id, sender, recipient, subject, sender_ip, alert, remind_if, remind_days) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [id, sender, recipient, subject, senderIp, !!alert, remind.if || null, remind.days || null]);
    return { id, sender, recipient, subject, alert: !!alert, remind_if: remind.if || null, remind_days: remind.days || null };
  },

  // Called at send time: fill in final metadata and mark as sent
  async markSent(id, { recipient, subject, sender, alert, senderIp, remind = {}, links = null }) {
    const rows = await q(`
      UPDATE tracked_emails
         SET recipient = COALESCE(NULLIF($2, ''), recipient),
             subject   = COALESCE(NULLIF($3, ''), subject),
             sender    = COALESCE(NULLIF($4, ''), sender),
             alert     = $5,
             sender_ip = COALESCE($6, sender_ip),
             remind_if   = $7,
             remind_days = $8,
             links     = COALESCE($9::jsonb, links),
             sent_at   = COALESCE(sent_at, now())
       WHERE id = $1
       RETURNING *`, [id, recipient || '', subject || '', sender || '', !!alert, senderIp, remind.if || null, remind.days || null,
                      links ? JSON.stringify(links) : null]);
    return rows[0];
  },

  // ── Clicks: alert on the first click of each link ─────────────────
  async recordClickReturningFirst(emailId, url, ip, userAgent) {
    const prior = await q('SELECT 1 FROM clicks WHERE email_id = $1 AND url = $2 LIMIT 1', [emailId, url]);
    const rows = await q('INSERT INTO clicks (email_id, url, ip, user_agent) VALUES ($1, $2, $3, $4) RETURNING id',
      [emailId, url, ip, userAgent]);
    return { id: rows[0].id, first: prior.length === 0 };
  },

  markClickAlerted(clickId) {
    return q('UPDATE clicks SET alerted = true WHERE id = $1', [clickId]);
  },

  // ── Status for the Gmail badge ────────────────────────────────────
  getStatus(ids) {
    return q(`
      SELECT e.id, e.sent_at, e.alert, e.remind_if, e.remind_days, e.remind_sent_at, e.replied_at,
        (SELECT COUNT(*)::int FROM opens  o WHERE o.email_id = e.id) AS open_count,
        (SELECT MAX(o.opened_at) FROM opens o WHERE o.email_id = e.id) AS last_opened,
        (SELECT COUNT(*)::int FROM clicks c WHERE c.email_id = e.id) AS click_count,
        (SELECT MAX(c.clicked_at) FROM clicks c WHERE c.email_id = e.id) AS last_clicked
      FROM tracked_emails e WHERE e.id = ANY($1::text[]) AND e.sent_at IS NOT NULL`, [ids]);
  },

  // ── Health (polled daily by Helm) ─────────────────────────────────
  async health() {
    await q('SELECT 1');
    const pending = await q(`
      SELECT COUNT(*)::int AS n FROM tracked_emails e
       WHERE e.alert AND e.sent_at > now() - interval '30 days'
         AND EXISTS (SELECT 1 FROM opens o WHERE o.email_id = e.id AND o.opened_at < now() - interval '3 days')
         AND NOT EXISTS (SELECT 1 FROM opens o WHERE o.email_id = e.id AND o.alerted)`);
    const last = await q('SELECT MAX(opened_at) AS t FROM opens');
    const worker = await q('SELECT MAX(reply_checked_at) AS t FROM tracked_emails');
    return { alerts_pending_over_3d: pending[0].n, last_open_at: last[0].t, last_reply_check_at: worker[0].t };
  },

  // ── Reminders ─────────────────────────────────────────────────────
  // "Not opened in N days": decided on the server alone
  dueNotOpened() {
    return q(`
      SELECT e.* FROM tracked_emails e
       WHERE e.remind_if = 'not_opened' AND e.remind_sent_at IS NULL AND e.sent_at IS NOT NULL
         AND e.sent_at < now() - make_interval(days => COALESCE(e.remind_days, 3))
         AND e.sent_at > now() - interval '60 days'
         AND NOT EXISTS (SELECT 1 FROM opens o WHERE o.email_id = e.id)`);
  },

  // "No reply in N days": the Mac worker checks Gmail for replies; it asks for this list
  pendingNoReply() {
    return q(`
      SELECT e.id, e.sender, e.recipient, e.subject, e.sent_at, e.remind_days, e.remind_sent_at,
             (e.remind_sent_at IS NULL AND e.sent_at < now() - make_interval(days => COALESCE(e.remind_days, 3))) AS due
        FROM tracked_emails e
       WHERE e.remind_if = 'no_reply' AND e.replied_at IS NULL AND e.sent_at IS NOT NULL
         AND e.sent_at > now() - interval '60 days'
       ORDER BY e.sent_at`);
  },

  async markReplyCheck(id, { replied, repliedAt, note }) {
    const rows = await q(`
      UPDATE tracked_emails
         SET reply_checked_at = now(),
             reply_check_note = $3,
             replied_at = CASE WHEN $2::boolean THEN COALESCE(replied_at, $4::timestamptz, now()) ELSE replied_at END
       WHERE id = $1 RETURNING *`, [id, !!replied, note || null, repliedAt || null]);
    return rows[0];
  },

  // Claim the reminder atomically so two runs can never send it twice
  async claimReminder(id) {
    const rows = await q('UPDATE tracked_emails SET remind_sent_at = now() WHERE id = $1 AND remind_sent_at IS NULL RETURNING *', [id]);
    return rows[0];
  },

  releaseReminder(id) {
    return q('UPDATE tracked_emails SET remind_sent_at = NULL WHERE id = $1', [id]);
  },

  // ── Daily digest data, per sender ────────────────────────────────
  digestRows() {
    return q(`
      SELECT e.id, e.sender, e.recipient, e.subject, e.sent_at, e.remind_if, e.remind_days, e.replied_at, e.remind_sent_at,
        (SELECT COUNT(*)::int FROM opens o WHERE o.email_id = e.id) AS opens_total,
        (SELECT COUNT(*)::int FROM opens o WHERE o.email_id = e.id AND o.opened_at > now() - interval '24 hours') AS opens_24h,
        (SELECT COUNT(*)::int FROM clicks c WHERE c.email_id = e.id AND c.clicked_at > now() - interval '24 hours') AS clicks_24h,
        (SELECT MAX(o.opened_at) FROM opens o WHERE o.email_id = e.id) AS last_opened
      FROM tracked_emails e
      WHERE e.sent_at IS NOT NULL AND e.sent_at > now() - interval '21 days' AND e.sender <> ''
      ORDER BY e.sent_at DESC`);
  },

  // Discard a draft that was never sent (tracking toggled off / compose closed)
  async deleteUnsent(id) {
    const rows = await q('DELETE FROM tracked_emails WHERE id = $1 AND sent_at IS NULL RETURNING id', [id]);
    return rows.length > 0;
  },

  // Sender's own Gmail displayed the message: stamp it and drop opens recorded in the last windowMs
  async markSelfView(id, windowMs) {
    await q('UPDATE tracked_emails SET last_self_view = now() WHERE id = $1 AND sent_at IS NOT NULL', [id]);
    const rows = await q(
      `DELETE FROM opens WHERE email_id = $1 AND opened_at > now() - ($2::int * interval '1 millisecond') RETURNING id`,
      [id, windowMs]);
    return rows.length;
  },

  async recordOpen(emailId, ip, userAgent, attributedTo = null) {
    const rows = await q('INSERT INTO opens (email_id, ip, user_agent, attributed_to) VALUES ($1, $2, $3, $4) RETURNING id',
      [emailId, ip, userAgent, attributedTo]);
    return rows[0].id;
  },

  // Boomerang-style rule: one alert per person. If the open is pinned to a recipient, alert on
  // that person's first open; if it can't be pinned, alert once per email.
  async shouldAlert(emailId, openId, attributedTo) {
    const rows = attributedTo
      ? await q('SELECT 1 FROM opens WHERE email_id = $1 AND id <> $2 AND attributed_to = $3 LIMIT 1', [emailId, openId, attributedTo])
      : await q('SELECT 1 FROM opens WHERE email_id = $1 AND id <> $2 AND alerted LIMIT 1', [emailId, openId]);
    return rows.length === 0;
  },

  markAlerted(openId) {
    return q('UPDATE opens SET alerted = true WHERE id = $1', [openId]);
  },

  recordClick(emailId, url, ip, userAgent) {
    return q('INSERT INTO clicks (email_id, url, ip, user_agent) VALUES ($1, $2, $3, $4)', [emailId, url, ip, userAgent]);
  },

  async getEmail(id) {
    const rows = await q('SELECT * FROM tracked_emails WHERE id = $1', [id]);
    return rows[0];
  },

  getAllEmails() {
    return q(`
      SELECT e.id, e.sender, e.recipient, e.subject, e.sent_at AS created_at, e.alert,
        (SELECT COUNT(*)::int FROM opens  o WHERE o.email_id = e.id) AS open_count,
        (SELECT COUNT(*)::int FROM clicks c WHERE c.email_id = e.id) AS click_count,
        (SELECT MIN(o.opened_at) FROM opens o WHERE o.email_id = e.id) AS first_opened,
        (SELECT COALESCE(array_agg(DISTINCT o.attributed_to), '{}') FROM opens o WHERE o.email_id = e.id AND o.attributed_to IS NOT NULL) AS opened_by,
        (SELECT COUNT(*)::int FROM opens o WHERE o.email_id = e.id AND o.attributed_to IS NULL) AS unattributed_opens
      FROM tracked_emails e
      WHERE e.sent_at IS NOT NULL
      ORDER BY e.sent_at DESC
      LIMIT 500
    `);
  },

  async countOpens(emailId) {
    const rows = await q('SELECT COUNT(*)::int AS n FROM opens WHERE email_id = $1', [emailId]);
    return rows[0].n;
  },

  getOpensForEmail(emailId) {
    return q('SELECT * FROM opens WHERE email_id = $1 ORDER BY opened_at DESC', [emailId]);
  },

  getClicksForEmail(emailId) {
    return q('SELECT * FROM clicks WHERE email_id = $1 ORDER BY clicked_at DESC', [emailId]);
  },
};
