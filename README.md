# GK Email Tracker

**A free, self-hosted Boomerang/Mailtrack alternative for Gmail.** See when your emails are opened and clicked, get reminded when nobody replies, and get one short digest every morning, all on a server *you* own. Nobody else, including me, ever sees who you email.

Made by [Greg Kowalczyk](https://gregkowalczyk.com). MIT licensed, no accounts, no subscription.

## What it does

| Feature | How it works |
|---|---|
| **Track** button in Gmail compose | Opt-in per email. Adds an invisible 1×1 image and routes links through your server. Untracked email is left alone. |
| 🔔 **Open alert** | Email to you on the first open (one alert per person where it can tell who opened). |
| 🔗 **Click alert** | Email to you on the first click of each link. A click means more than an open. |
| ⏰ **Remind me** | "If no reply in 1/3/7 days" or "if not opened in 3/7 days". The reminder is an email to you. |
| **Status line** | Open a tracked email in Gmail and see "👁 Opened 3× · last 2h ago · 🔗 1 click" above it. Only you see it. |
| **Daily digest** | 7 AM (Toronto time, change it in `server/vercel.json`): what was opened, clicked, replied to, still waiting, and never opened. Sent only when there's something to say. |
| **Schedule send** | Gmail's own Schedule send works with tracking. |
| **No false opens from you** | Your own views of the sent email are filtered out. |
| **Dashboard** | All tracked emails, opens and clicks at your server's address. |

## What it works with

- **Mail:** **Gmail and Google Workspace in the browser** (mail.google.com). The extension adds its buttons to Gmail's compose window, so it doesn't work inside Outlook.com, Yahoo or Apple Mail, or in phone apps. *Recipients* can use any mail app: opens are detected from Gmail, Outlook, Apple Mail, Yahoo and others.
- **Browser:** Chrome and any Chromium browser that loads Chrome extensions: Edge, Brave, Arc, Opera, Comet and others. Not Firefox or Safari.
- **"Remind me if no reply":** needs a small script on your computer that checks your Gmail threads through [Inbox Switchboard](https://github.com/kowalcg/inbox-switchboard) (free). Everything else runs on the server alone.

## How it fits together

```
Gmail + extension ──► your tracker server (Vercel, free) ──► your database (Neon, free)
                              │
                              └──► Resend (free) ──► alert / reminder / digest emails to you
recipient's mail app ──► loads the 1×1 image / clicks a link ──► your server records it
your computer (optional) ──► reply-checker ──► Inbox Switchboard ──► your Gmail (read-only)
```

Everything is yours: your Vercel project, your database, your Resend account. The extension talks only to Gmail and to the server address you type into it.

## Setup

About 15 minutes. You need free accounts at [Vercel](https://vercel.com), [Neon](https://neon.tech) (or create the database from inside Vercel) and, for alerts, [Resend](https://resend.com).

### 1. Put the server online

1. Click **[Deploy with Vercel](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fkowalcg%2Fgk-email-tracker&root-directory=server&project-name=gk-email-tracker&repository-name=gk-email-tracker&env=TRACKER_API_KEY,CRON_SECRET&envDescription=TRACKER_API_KEY%20and%20CRON_SECRET%3A%20any%20long%20random%20strings.%20Keep%20TRACKER_API_KEY%20for%20step%203.&envLink=https%3A%2F%2Fgithub.com%2Fkowalcg%2Fgk-email-tracker%2Fblob%2Fmain%2Fserver%2F.env.example)**. It copies this project to your GitHub and asks for two values:
   - `TRACKER_API_KEY`: a long random string. Make one with `openssl rand -hex 32` in Terminal, or use a password manager. **Save it**: the extension needs it.
   - `CRON_SECRET`: another random string.
2. When it finishes, open the project in Vercel → **Storage** → **Create Database** → **Neon** → connect it to the project. This sets `DATABASE_URL` for you.
3. **Deployments** → ⋯ → **Redeploy**, so the server picks up the database.
4. Open `https://<your-project>.vercel.app/api/health`. You should see `"ok":true`.

### 2. Turn on alert emails (recommended)

1. At [resend.com](https://resend.com) → **API Keys** → create a key.
2. In Vercel → **Settings** → **Environment Variables**, add:
   - `RESEND_API_KEY` = that key
   - `NOTIFY_FROM` = `GK Email Tracker <onboarding@resend.dev>`
3. Redeploy.

`onboarding@resend.dev` can only email the address you signed up to Resend with, so sign up to Resend with the Gmail address you send from. If you send from several addresses, [verify a domain](https://resend.com/docs/dashboard/domains/introduction) in Resend and set `NOTIFY_FROM` to an address on it, e.g. `GK Email Tracker <tracker@yourdomain.com>`.

### 3. Install the extension

1. Download **gk-email-tracker-extension.zip** from the [latest release](https://github.com/kowalcg/gk-email-tracker/releases/latest) (or from [gregkowalczyk.com/tools](https://gregkowalczyk.com/tools/)) and unzip it.
2. In Chrome, go to `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`).
3. Turn on **Developer mode** (top right) → **Load unpacked** → pick the unzipped folder.
4. Click the GK Email Tracker icon in the toolbar (pin it from the puzzle-piece menu) and enter:
   - **Your tracker server:** `https://<your-project>.vercel.app`
   - **API key:** your `TRACKER_API_KEY`
5. **Save**. The dot turns green when it's connected.
6. Reload Gmail. Next to **Send** you'll see **Track · 🔔 · ⏰**.

### 4. Optional: "remind me if no reply"

This runs on your computer, because only your computer can read your mailbox.

1. Set up [Inbox Switchboard](https://github.com/kowalcg/inbox-switchboard) and connect the Gmail address(es) you send from.
2. In Vercel add `TRACKER_WORKER_KEY` (another random string) and redeploy.
3. Download `reply-checker/check-replies.mjs` and test it:
   ```bash
   TRACKER_URL=https://<your-project>.vercel.app TRACKER_WORKER_KEY=<your key> node check-replies.mjs --dry-run
   ```
4. Run it every hour:
   - **Mac:** edit and load [`reply-checker/com.gk-email-tracker.replies.plist`](reply-checker/com.gk-email-tracker.replies.plist) (instructions inside).
   - **Windows:** Task Scheduler → run `node C:\path\check-replies.mjs` hourly, with the two variables set.
   - **Linux:** `0 * * * * TRACKER_URL=… TRACKER_WORKER_KEY=… node /path/check-replies.mjs`

Without it, "if no reply" reminders never fire. Everything else still works.

## Using it

- **Track** = this email is tracked (green). Off by default.
- 🔔 = also email me on the first open and first clicks. Turns Track on.
- ⏰ = remind me if no reply / not opened in N days. Turns Track on.
- To track people separately, send each person their own email. One email carries one tracking image, so with several recipients the tracker can't always tell who opened.

## Honest limits

- **Open tracking is roughly right, not exact.** Some mail apps block images (no open recorded). Apple Mail Privacy Protection loads images automatically (an "open" that wasn't one). Replies and clicks are the reliable signals.
- **Gmail changes its page from time to time.** If the buttons disappear, update the extension.
- **Privacy law:** tracking images can need consent in some places (e.g. the EU/UK under GDPR/ePrivacy). Use it for ordinary 1:1 business email and follow the rules where your recipients live.

## Privacy and security

- Your data lives only in your database. The extension sends compose metadata (recipient, subject, sender) only to the server address you enter.
- The API and dashboard need your `TRACKER_API_KEY`. The tracking image, link redirect and `/api/health` are public, because recipients' mail apps must reach them; they reveal nothing about your email.
- The key is stored in the extension's local storage and in your browser's local storage for the dashboard.
- `reply-checker` reads only the threads of emails you asked to be reminded about, and only reports "replied / not yet" back to your server.
- See [SECURITY.md](SECURITY.md) to report a problem.

## Project layout

```
extension/      Chrome extension (Manifest V3, no build step)
server/         Node/Express server, runs on Vercel (api/index.js) or anywhere (node index.js)
reply-checker/  optional "no reply" checker (Node 18+, no dependencies)
```

Run the server locally: `cd server && npm ci && cp .env.example .env` (fill it in), then `node --env-file=.env index.js` → http://localhost:3000.

## License

MIT © Greg Kowalczyk. Free to use, change and share.
