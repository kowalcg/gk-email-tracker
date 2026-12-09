/**
 * content.js — Gmail content script for GK Email Tracker (v1.6).
 *
 * Why this design: Gmail sends the draft it last autosaved to its servers, NOT the live
 * page DOM. Injecting the pixel a split second before Send therefore never reaches the
 * recipient. So we:
 *   1. create a tracking record and insert the pixel as soon as a compose window appears
 *      (only after the user turns Track ON — tracking is opt-in), and keep it there while the user writes — Gmail's autosave
 *      carries it into the real draft;
 *   2. rewrite links continuously (originals kept in data-tg-orig) for the same reason;
 *   3. on Send, nudge Gmail to save, wait for the autosave, then PATCH the server with the
 *      final recipient/subject/sender/bell flag and let the send proceed.
 */

(() => {
  'use strict';

  const CHECK_EVERY_MS = 1500;      // keep pixel/links present while composing
  const SAVE_SETTLE_MS = 2500;      // Gmail autosave debounce after our nudge

  const injectedComposes = new WeakSet();
  const composeState = new WeakMap(); // compose -> { tracking, alert, id, pixelUrl, clickBase, sending, lastNudge }
  const activeComposes = new Set();

  // ── Helpers ───────────────────────────────────────────────────────
  const getBody = (compose) =>
    compose.querySelector('div[contenteditable="true"][role="textbox"]') ||
    compose.querySelector('div.Am.Al.editable');

  function readMeta(compose) {
    const recipientEls = compose.querySelectorAll('span[email], input[name="to"]');
    const recipients = [...recipientEls]
      .map(el => el.getAttribute('email') || el.value || '')
      .filter(Boolean);
    const subjectEl = compose.querySelector('input[name="subjectbox"]');
    const fromEl = compose.querySelector('input[name="from"]');
    const titleMatch = document.title.match(/([\w.+-]+@[\w.-]+\.\w+)/);
    return {
      recipient: recipients.join(', ') || '',
      subject: subjectEl?.value || '',
      sender: fromEl?.value || titleMatch?.[1] || '',
    };
  }

  function nudgeAutosave(compose) {
    const body = getBody(compose);
    if (!body) return;
    body.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
    body.dispatchEvent(new Event('change', { bubbles: true }));
    composeState.get(compose).lastNudge = Date.now();
  }

  // ── Pixel + link maintenance ──────────────────────────────────────
  function ensureTracked(compose) {
    const state = composeState.get(compose);
    if (!state || !state.tracking || !state.id) return;
    const body = getBody(compose);
    if (!body) return;

    // A reopened draft can still carry the pixel of an earlier (discarded) record — drop it
    body.querySelectorAll('img[data-tg-id]').forEach(img => { if (img.getAttribute('data-tg-id') !== state.id) img.remove(); });
    state.lastMeta = readMeta(compose);   // kept for Schedule send, where the compose is gone before we can read it

    let pixel = body.querySelector(`img[data-tg-id="${state.id}"]`);
    if (!pixel) {
      pixel = document.createElement('img');
      pixel.src = state.pixelUrl;
      pixel.width = 1; pixel.height = 1;
      pixel.alt = '';
      pixel.setAttribute('data-tg-id', state.id);
      pixel.style.cssText = 'display:block;width:1px;height:1px;opacity:0;border:0;';
      body.appendChild(pixel);
      nudgeAutosave(compose);
    }

    body.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href');
      if (!href || href.startsWith('mailto:') || href.startsWith('#') || a.hasAttribute('data-tg-orig')) return;
      if (href.includes('/click/')) return;
      a.setAttribute('data-tg-orig', href);
      a.setAttribute('href', state.clickBase + encodeURIComponent(href));
    });
    // The server only follows links on this list (see /click/ on the server)
    state.links = [...body.querySelectorAll('a[data-tg-orig]')].map(a => a.getAttribute('data-tg-orig')).slice(0, 200);
  }

  function removeTracking(compose) {
    const body = getBody(compose);
    if (!body) return;
    body.querySelectorAll('img[data-tg-id]').forEach(img => img.remove());
    body.querySelectorAll('a[data-tg-orig]').forEach(a => {
      a.setAttribute('href', a.getAttribute('data-tg-orig'));
      a.removeAttribute('data-tg-orig');
    });
    nudgeAutosave(compose);
  }

  async function startTracking(compose) {
    const state = composeState.get(compose);
    if (state.id) { ensureTracked(compose); return; }
    const meta = readMeta(compose);
    const response = await chrome.runtime.sendMessage({
      type: 'CREATE_TRACKED_EMAIL', recipient: meta.recipient, subject: meta.subject, sender: meta.sender, alert: state.alert, remind: state.remind,
    });
    if (!response?.success) {
      console.warn('[GK Tracker] Could not reach server:', response?.error);
      state.tracking = false; state.alert = false; state.remind = null;
      if (state.onSetupError) state.onSetupError(response?.error || 'Could not reach your tracker server');
      return;
    }
    state.id = response.data.id;
    state.pixelUrl = response.data.trackingPixelUrl;
    state.clickBase = response.data.clickBaseUrl;
    ensureTracked(compose);
    console.log('[GK Tracker] Pixel placed in draft', state.id);
  }

  // ── UI: Track + bell buttons ──────────────────────────────────────
  function injectButtons(compose, sendBtn) {
    composeState.set(compose, { tracking: false, alert: false, remind: null, id: null, sending: false, lastNudge: 0 });
    activeComposes.add(compose);

    const btn = document.createElement('div');
    btn.className = 'tg-track-toggle';
    btn.setAttribute('role', 'button'); btn.setAttribute('tabindex', '0');
    btn.innerHTML = '<span class="tg-track-icon">&#9679;</span><span class="tg-track-label">Track</span>';
    const paintTrack = (on) => {
      const lbl = btn.querySelector('.tg-track-label'); if (lbl) lbl.textContent = 'Track';
      Object.assign(btn.style, {
        display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '4px 12px', marginLeft: '8px',
        borderRadius: '4px', fontSize: '13px', fontWeight: '500', cursor: 'pointer', userSelect: 'none', transition: 'all 0.2s',
        background: on ? 'rgba(34,197,94,0.15)' : 'rgba(113,113,122,0.15)',
        color: on ? '#22c55e' : '#71717a',
        border: on ? '1px solid rgba(34,197,94,0.3)' : '1px solid rgba(113,113,122,0.3)',
      });
      btn.title = on ? 'Email tracking is ON' : 'Email tracking is OFF';
    };
    paintTrack(false);

    const bell = document.createElement('div');
    bell.className = 'tg-alert-toggle';
    bell.setAttribute('role', 'button'); bell.setAttribute('tabindex', '0');
    bell.innerHTML = '<span class="tg-alert-icon">&#128276;</span>';
    const paintBell = (on) => {
      Object.assign(bell.style, {
        display: 'inline-flex', alignItems: 'center', padding: '4px 8px', marginLeft: '6px',
        borderRadius: '4px', fontSize: '14px', cursor: 'pointer', userSelect: 'none', transition: 'all 0.2s',
        background: on ? 'rgba(245,158,11,0.18)' : 'rgba(113,113,122,0.10)',
        border: on ? '1px solid rgba(245,158,11,0.5)' : '1px solid rgba(113,113,122,0.3)',
        opacity: on ? '1' : '0.55',
      });
      bell.title = on ? 'Alert me on first open: ON' : 'Alert me on first open: OFF';
    };
    paintBell(false);

    // Reminder (Boomerang-style): "remind me if no reply / not opened in N days"
    const clock = document.createElement('div');
    clock.className = 'tg-remind-toggle';
    clock.setAttribute('role', 'button'); clock.setAttribute('tabindex', '0');
    const paintClock = (r) => {
      clock.innerHTML = r ? `<span>&#9200;</span><span style="font-size:12px;margin-left:3px">${r.if === 'no_reply' ? 'No reply' : 'Not opened'} ${r.days}d</span>`
                          : '<span>&#9200;</span>';
      Object.assign(clock.style, {
        display: 'inline-flex', alignItems: 'center', padding: '4px 8px', marginLeft: '6px',
        borderRadius: '4px', fontSize: '14px', cursor: 'pointer', userSelect: 'none', transition: 'all 0.2s',
        background: r ? 'rgba(37,99,235,0.14)' : 'rgba(113,113,122,0.10)',
        border: r ? '1px solid rgba(37,99,235,0.45)' : '1px solid rgba(113,113,122,0.3)',
        color: r ? '#1d4ed8' : 'inherit', opacity: r ? '1' : '0.55',
      });
      clock.title = r ? `Reminder: email me if ${r.if === 'no_reply' ? 'no reply' : 'not opened'} in ${r.days} day${r.days === 1 ? '' : 's'} (click to change)`
                      : 'Remind me if no reply / not opened';
    };
    paintClock(null);

    // If the server isn't set up / reachable, say so on the button instead of failing silently
    composeState.get(compose).onSetupError = (msg) => {
      paintTrack(false); paintBell(false); paintClock(null);
      btn.title = `Not tracking: ${msg}. Click the GK Email Tracker icon in the toolbar to set it up.`;
      btn.style.color = '#b91c1c'; btn.style.borderColor = 'rgba(185,28,28,0.4)';
      btn.querySelector('.tg-track-label').textContent = 'Set up';
    };

    clock.addEventListener('click', (e) => {
      e.stopPropagation();
      openRemindMenu(clock, composeState.get(compose).remind, (choice) => {
        const state = composeState.get(compose);
        state.remind = choice;
        paintClock(choice);
        if (choice && !state.tracking) { state.tracking = true; paintTrack(true); startTracking(compose); }
      });
    });

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const state = composeState.get(compose);
      state.tracking = !state.tracking;
      paintTrack(state.tracking);
      if (state.tracking) startTracking(compose);
      else { removeTracking(compose); state.alert = false; paintBell(false); state.remind = null; paintClock(null); }
    });

    bell.addEventListener('click', (e) => {
      e.stopPropagation();
      const state = composeState.get(compose);
      state.alert = !state.alert;
      if (state.alert && !state.tracking) { state.tracking = true; paintTrack(true); startTracking(compose); }
      paintBell(state.alert);
    });

    const sendRow = sendBtn.parentElement;
    if (sendRow) {
      sendRow.style.display = 'flex';
      sendRow.style.alignItems = 'center';
      sendRow.appendChild(btn);
      sendRow.appendChild(bell);
      sendRow.appendChild(clock);
    }

    interceptSend(compose, sendBtn);
    // Tracking is opt-in: nothing is created or injected until Track (or the bell) is clicked.
  }

  // ── Send interception ─────────────────────────────────────────────
  function interceptSend(compose, sendBtn) {
    const handler = async (e) => {
      const state = composeState.get(compose);
      if (!state || state.sending) return;          // second pass: let Gmail send
      if (!state.tracking || !state.id) return;     // nothing to finalise

      e.stopImmediatePropagation();
      e.preventDefault();
      state.sending = true;

      try {
        ensureTracked(compose);
        // Make sure Gmail's autosave has captured the pixel before the send goes out
        const sinceNudge = Date.now() - state.lastNudge;
        if (sinceNudge < SAVE_SETTLE_MS) {
          await new Promise(r => setTimeout(r, SAVE_SETTLE_MS - sinceNudge));
        }
        const meta = readMeta(compose);
        const response = await chrome.runtime.sendMessage({
          type: 'MARK_SENT', id: state.id, meta: { ...meta, alert: state.alert, ...remindMeta(state), links: state.links || [] },
        });
        if (!response?.success) console.warn('[GK Tracker] Could not mark as sent:', response?.error);
        else console.log('[GK Tracker] Sent + tracked ->', meta.recipient);
      } catch (err) {
        console.error('[GK Tracker] Error at send:', err);
      }
      activeComposes.delete(compose);
      sendBtn.click();
    };

    sendBtn.addEventListener('mousedown', handler, true);
    compose.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) handler(e);
    }, true);

    // Gmail "Schedule send" (arrow next to Send) bypasses the Send button. Remember the intent;
    // when the compose closes with Gmail's "Send scheduled" toast showing, mark it sent.
    compose.addEventListener('mousedown', (e) => {
      const more = e.target.closest('[data-tooltip*="send options"], [aria-label*="send options"], [data-tooltip*="Schedule send"]');
      const state = composeState.get(compose);
      if (!more || !state?.tracking || !state.id) return;
      state.scheduleIntent = Date.now();
      ensureTracked(compose);
      nudgeAutosave(compose);
    }, true);
  }

  const SCHEDULE_INTENT_MS = 3 * 60 * 1000;
  function gmailSaysScheduled() {
    return Array.from(document.querySelectorAll('[role="alert"], .bAq, .aT, .vh')).some(el => /scheduled/i.test(el.textContent || ''));
  }

  // ── Discovery + maintenance loops ─────────────────────────────────
  function scanForComposeWindows() {
    const sendButtons = document.querySelectorAll('[role="button"][data-tooltip*="Send"], div.T-I.J-J5-Ji.aoO');
    sendButtons.forEach(sendBtn => {
      const compose = sendBtn.closest('div.M9') || sendBtn.closest('div[role="dialog"]') || sendBtn.closest('table.IZ');
      if (!compose || injectedComposes.has(compose)) return;
      injectedComposes.add(compose);
      injectButtons(compose, sendBtn);
    });
  }

  setInterval(() => {
    activeComposes.forEach(compose => {
      if (!document.contains(compose)) {
        // Compose closed without sending (discarded or sent via another path)
        const state = composeState.get(compose);
        activeComposes.delete(compose);
        if (!state?.id || state.sending) return;
        const recentIntent = state.scheduleIntent && Date.now() - state.scheduleIntent < SCHEDULE_INTENT_MS;
        if (recentIntent && gmailSaysScheduled()) {
          state.sending = true;
          chrome.runtime.sendMessage({ type: 'MARK_SENT', id: state.id, meta: { ...(state.lastMeta || {}), alert: state.alert, ...remindMeta(state), links: state.links || [] } })
            .then(r => console.log('[GK Tracker] Scheduled + tracked ->', state.lastMeta?.recipient, r?.success))
            .catch(err => console.error('[GK Tracker] Schedule mark failed:', err));
        } else {
          chrome.runtime.sendMessage({ type: 'DISCARD_DRAFT', id: state.id });
        }
        return;
      }
      ensureTracked(compose);
    });
  }, CHECK_EVERY_MS);


  // ── Reminder menu ─────────────────────────────────────────────────
  const REMIND_OPTIONS = [
    { label: 'If no reply in 1 day', v: { if: 'no_reply', days: 1 } },
    { label: 'If no reply in 3 days', v: { if: 'no_reply', days: 3 } },
    { label: 'If no reply in 7 days', v: { if: 'no_reply', days: 7 } },
    { label: 'If not opened in 3 days', v: { if: 'not_opened', days: 3 } },
    { label: 'If not opened in 7 days', v: { if: 'not_opened', days: 7 } },
    { label: 'No reminder', v: null },
  ];

  function remindMeta(state) {
    return state.remind ? { remind_if: state.remind.if, remind_days: state.remind.days } : { remind_if: null };
  }

  function openRemindMenu(anchor, current, onPick) {
    document.querySelectorAll('.tg-remind-menu').forEach(m => m.remove());
    const menu = document.createElement('div');
    menu.className = 'tg-remind-menu';
    Object.assign(menu.style, {
      position: 'fixed', zIndex: 99999, background: '#fff', color: '#111', borderRadius: '8px',
      boxShadow: '0 6px 24px rgba(0,0,0,0.18)', border: '1px solid #e5e7eb', padding: '6px 0',
      fontFamily: 'Google Sans, Roboto, Arial, sans-serif', fontSize: '13px', minWidth: '210px',
    });
    const head = document.createElement('div');
    head.textContent = 'Remind me (by email)';
    Object.assign(head.style, { padding: '4px 14px 6px', color: '#6b7280', fontSize: '12px' });
    menu.appendChild(head);
    REMIND_OPTIONS.forEach(o => {
      const item = document.createElement('div');
      const on = JSON.stringify(o.v) === JSON.stringify(current);
      item.textContent = (on ? '✓ ' : '') + o.label;
      Object.assign(item.style, { padding: '7px 14px', cursor: 'pointer', fontWeight: on ? '600' : '400' });
      item.addEventListener('mouseenter', () => { item.style.background = '#f3f4f6'; });
      item.addEventListener('mouseleave', () => { item.style.background = ''; });
      item.addEventListener('click', (e) => { e.stopPropagation(); menu.remove(); onPick(o.v); });
      menu.appendChild(item);
    });
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    const h = menu.offsetHeight;
    menu.style.left = `${Math.min(r.left, window.innerWidth - 230)}px`;
    menu.style.top = `${r.top - h - 6 > 0 ? r.top - h - 6 : r.bottom + 6}px`;
    setTimeout(() => document.addEventListener('click', function close() {
      menu.remove(); document.removeEventListener('click', close);
    }), 0);
  }

  // ── Status line on tracked emails you view (thread view / Sent) ───
  // Shows "Opened 3x · last 2h ago · 1 click" above the message. Only you see it; it is not
  // part of the email.
  const STATUS_REFRESH_MS = 60000;
  const statusCache = new Map(); // id -> { data, at }

  function ago(iso) {
    if (!iso) return '';
    const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  }

  function statusText(d) {
    const parts = [];
    if (d.open_count) parts.push(`👁 Opened ${d.open_count}× · last ${ago(d.last_opened)}`);
    else parts.push(`Not opened yet · sent ${ago(d.sent_at)}`);
    if (d.click_count) parts.push(`🔗 ${d.click_count} click${d.click_count === 1 ? '' : 's'}`);
    if (d.replied_at) parts.push('✅ Replied');
    else if (d.remind_if && !d.remind_sent_at) parts.push(`⏰ Reminder if ${d.remind_if === 'no_reply' ? 'no reply' : 'not opened'} in ${d.remind_days}d`);
    else if (d.remind_sent_at) parts.push('⏰ Reminder sent');
    return parts.join('   ·   ');
  }

  function paintBadge(bodyEl, id, d) {
    let badge = bodyEl.parentElement && bodyEl.parentElement.querySelector(`:scope > .tg-status[data-tg-badge="${id}"]`);
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'tg-status';
      badge.setAttribute('data-tg-badge', id);
      Object.assign(badge.style, {
        display: 'inline-block', margin: '4px 0 8px', padding: '4px 10px', borderRadius: '12px',
        fontSize: '12px', fontFamily: 'Google Sans, Roboto, Arial, sans-serif',
        background: 'rgba(34,197,94,0.10)', border: '1px solid rgba(34,197,94,0.30)', color: '#166534',
      });
      badge.title = 'GK Email Tracker — visible only to you';
      bodyEl.parentElement.insertBefore(badge, bodyEl);
    }
    const txt = statusText(d);
    if (badge.textContent !== txt) badge.textContent = txt;
    const cold = !d.open_count;
    badge.style.background = cold ? 'rgba(113,113,122,0.10)' : 'rgba(34,197,94,0.10)';
    badge.style.borderColor = cold ? 'rgba(113,113,122,0.30)' : 'rgba(34,197,94,0.30)';
    badge.style.color = cold ? '#3f3f46' : '#166534';
  }

  let statusTimer = null;
  function scheduleStatus() {
    if (statusTimer) return;
    statusTimer = setTimeout(async () => {
      statusTimer = null;
      const targets = new Map(); // id -> [bodyEl]
      document.querySelectorAll('img[src*="/track/"]').forEach(img => {
        if (img.closest('[contenteditable="true"]')) return;
        const m = TRACK_RE.exec(img.getAttribute('src') || '');
        const body = img.closest('.a3s') || img.closest('.ii');
        if (!m || !body || !body.parentElement) return;
        if (!targets.has(m[1])) targets.set(m[1], []);
        targets.get(m[1]).push(body);
      });
      if (!targets.size) return;
      const stale = [...targets.keys()].filter(id => !statusCache.has(id) || Date.now() - statusCache.get(id).at > STATUS_REFRESH_MS);
      if (stale.length) {
        const r = await chrome.runtime.sendMessage({ type: 'GET_STATUS', ids: stale }).catch(() => null);
        if (r?.success) {
          for (const d of r.data) statusCache.set(d.id, { data: d, at: Date.now() });
          // ids the server doesn't know (never sent / deleted): remember so we don't ask again
          for (const id of stale) if (!statusCache.has(id)) statusCache.set(id, { data: null, at: Date.now() });
        }
      }
      for (const [id, bodies] of targets) {
        const d = statusCache.get(id)?.data;
        if (d) bodies.forEach(b => paintBadge(b, id, d));
      }
    }, 800);
  }
  setInterval(scheduleStatus, STATUS_REFRESH_MS);

  // ── Self-view detection ───────────────────────────────────────────
  // When Gmail shows the sender one of their own tracked messages (the thread right after Send,
  // or the Sent folder later), Gmail's image proxy fetches the pixel and it would count as an
  // open. Tell the server so it discards those hits. Compose bodies are skipped: drafts are
  // ignored server-side anyway.
  const SELF_VIEW_REPING_MS = 15000;
  const lastSelfPing = new Map(); // id -> timestamp
  const TRACK_RE = /\/track\/([0-9a-f-]{36})\.png/i;

  function scanForSelfViews() {
    document.querySelectorAll('img[src*="/track/"]').forEach(img => {
      if (img.closest('[contenteditable="true"]')) return;
      const m = TRACK_RE.exec(img.getAttribute('src') || '');
      if (!m) return;
      const id = m[1];
      const now = Date.now();
      if (now - (lastSelfPing.get(id) || 0) < SELF_VIEW_REPING_MS) return;
      lastSelfPing.set(id, now);
      chrome.runtime.sendMessage({ type: 'SELF_VIEW', id });
    });
  }

  new MutationObserver(() => { scanForComposeWindows(); scanForSelfViews(); scheduleStatus(); })
    .observe(document.body, { childList: true, subtree: true });
  scanForComposeWindows();
  scanForSelfViews();
  console.log('[GK Email Tracker] Content script loaded (v1.7.1, tracking opt-in).');
})();
