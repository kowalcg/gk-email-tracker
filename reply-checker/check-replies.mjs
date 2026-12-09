#!/usr/bin/env node
/**
 * check-replies.mjs — "Remind me if no reply" for GK Email Tracker.
 *
 * Your tracker server can't read your mailbox, so this small script does the reply check on
 * your own computer and reports back:
 *   1. asks your tracker which emails are waiting on a reply,
 *   2. finds each one in your Sent mail and reads its Gmail thread,
 *   3. tells the tracker "replied" or "no reply yet". When the reminder is due and nobody has
 *      replied, the tracker emails you the reminder.
 *
 * Mailbox access goes through Inbox Switchboard (https://github.com/kowalcg/inbox-switchboard),
 * a free MCP server that keeps your Gmail sign-ins in your OS password vault. This script only
 * uses its read tools (search_mail, get_message, get_thread). Gmail mailboxes only.
 *
 * Needs Node 18+ and two environment variables:
 *   TRACKER_URL         e.g. https://your-tracker.vercel.app
 *   TRACKER_WORKER_KEY  the same value you set on the server
 * Optional:
 *   INBOX_SWITCHBOARD_CMD  command that starts Inbox Switchboard
 *                          (default: npx -y github:kowalcg/inbox-switchboard)
 *
 *   node check-replies.mjs            normal run
 *   node check-replies.mjs --dry-run  check Gmail and print results, report nothing
 *
 * Run it every hour (see README: launchd on Mac, Task Scheduler on Windows, cron on Linux).
 */

import { spawn } from 'node:child_process';

const TRACKER_URL = (process.env.TRACKER_URL || '').replace(/\/+$/, '');
const WORKER_KEY = process.env.TRACKER_WORKER_KEY || '';
const SWITCHBOARD = process.env.INBOX_SWITCHBOARD_CMD || 'npx -y github:kowalcg/inbox-switchboard';
const DRY = process.argv.includes('--dry-run');

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/i;
const AUTO_REPLY = /automatic reply|auto[- ]?reply|out of (the )?office|away from the office|on vacation|undeliverable|delivery status notification|mail delivery (failed|subsystem)/i;

const log = (msg) => console.log(`${new Date().toISOString().replace('T', ' ').slice(0, 19)} ${msg}`);

// ── Tiny MCP client over stdio (newline-delimited JSON-RPC) ─────────
function startSwitchboard() {
  const [cmd, ...args] = SWITCHBOARD.split(' ');
  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '';
  let nextId = 1;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message || 'MCP error')) : p.resolve(msg.result);
    }
  });
  child.on('exit', (code) => {
    for (const p of pending.values()) p.reject(new Error(`Inbox Switchboard exited (${code})`));
    pending.clear();
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.delete(id)) reject(new Error(`${method} timed out`)); }, 120000).unref();
  });
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  return {
    async init() {
      await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'gk-email-tracker-reply-checker', version: '1.0.0' } });
      notify('notifications/initialized', {});
    },
    async tool(name, args) {
      const r = await request('tools/call', { name, arguments: args });
      const text = (r?.content || []).map(c => c.text || '').join('');
      if (r?.isError) throw new Error(text || `${name} failed`);
      try { return JSON.parse(text); } catch { return text; }
    },
    close() { child.stdin.end(); child.kill(); },
  };
}

// ── Tracker API ─────────────────────────────────────────────────────
async function tracker(method, path, body) {
  const res = await fetch(TRACKER_URL + path, {
    method,
    headers: { 'x-tracker-key': WORKER_KEY, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Tracker ${method} ${path}: HTTP ${res.status}`);
  return res.json();
}

// ── Gmail logic ─────────────────────────────────────────────────────
const header = (msg, name) => (msg?.payload?.headers || []).find(h => h.name.toLowerCase() === name.toLowerCase())?.value || '';

async function connectedMailboxes(sb) {
  const r = await sb.tool('list_mailboxes', {});
  const text = typeof r === 'string' ? r : JSON.stringify(r);
  return new Set((text.match(new RegExp(EMAIL_RE.source, 'gi')) || []).map(s => s.toLowerCase()));
}

// The message in Sent with this subject, closest to the tracker's send time
async function findSent(sb, account, subject, sentMs) {
  const clean = subject.replace(/["\\]/g, ' ').trim();
  const after = Math.floor(sentMs / 1000) - 2 * 86400;
  const r = await sb.tool('search_mail', { account, query: `in:sent subject:"${clean}" after:${after}`, maxResults: 20 });
  let best = null;
  for (const m of r.messages || []) {
    const meta = await sb.tool('get_message', { account, messageId: m.id, format: 'metadata' });
    const t = Number(meta.internalDate || 0);
    if (Math.abs(t - sentMs) > 3 * 3600 * 1000) continue;
    if (!best || Math.abs(t - sentMs) < Math.abs(best.t - sentMs)) best = { threadId: meta.threadId, t };
  }
  return best;
}

// First message after ours from someone else (auto-replies ignored)
async function replyInThread(sb, account, threadId, afterMs) {
  const th = await sb.tool('get_thread', { account, threadId, format: 'metadata' });
  for (const m of th.messages || []) {
    const t = Number(m.internalDate || 0);
    if (t <= afterMs) continue;
    const from = (header(m, 'From').match(EMAIL_RE) || [''])[0].toLowerCase();
    if (!from || from === account.toLowerCase()) continue;
    const auto = header(m, 'Auto-Submitted').toLowerCase();
    if ((auto && auto !== 'no') || AUTO_REPLY.test(header(m, 'Subject'))) continue;
    return { from, t };
  }
  return null;
}

async function main() {
  if (!TRACKER_URL || !WORKER_KEY) {
    console.error('Set TRACKER_URL and TRACKER_WORKER_KEY first (see README).');
    process.exit(2);
  }
  const pending = await tracker('GET', '/api/worker/no-reply');
  log(`${pending.length} email(s) waiting on a reply`);
  if (!pending.length) return;

  const sb = startSwitchboard();
  try {
    await sb.init();
    const connected = await connectedMailboxes(sb);
    for (const e of pending) {
      const sender = (e.sender || '').toLowerCase();
      const label = `${e.recipient} — ${String(e.subject).slice(0, 50)}`;
      if (!connected.has(sender)) { log(`SKIP ${label}: ${sender || '(unknown sender)'} isn't connected to Inbox Switchboard`); continue; }
      const sentMs = Date.parse(e.sent_at);
      let body;
      try {
        const found = await findSent(sb, sender, e.subject, sentMs);
        if (!found) { log(`SKIP ${label}: not found in Sent mail`); continue; }
        const reply = await replyInThread(sb, sender, found.threadId, found.t);
        body = reply
          ? { replied: true, replied_at: new Date(reply.t).toISOString(), note: `reply from ${reply.from}` }
          : { replied: false, note: `thread ${found.threadId}: no reply yet` };
      } catch (err) {
        log(`ERROR ${label}: ${err.message}`);
        continue;
      }
      if (DRY) { log(`DRY ${label}: ${JSON.stringify(body)}`); continue; }
      const r = await tracker('POST', `/api/worker/no-reply/${e.id}`, body);
      log(`${r.replied ? 'REPLIED' : 'WAITING'} ${label}${r.reminded ? '  -> reminder sent' : ''}`);
    }
  } finally {
    sb.close();
  }
}

main().then(() => process.exit(0)).catch((err) => { log(`FAILED: ${err.message}`); process.exit(1); });
