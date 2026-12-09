# Security

GK Email Tracker is self-hosted: each person runs their own server, database and mail account, and the author has no access to any of them.

**Report a problem:** open a private advisory at https://github.com/kowalcg/gk-email-tracker/security/advisories/new (please don't open a public issue for security bugs).

What to keep secret: `TRACKER_API_KEY`, `CRON_SECRET`, `TRACKER_WORKER_KEY`, `RESEND_API_KEY`, `DATABASE_URL`. Keep them in Vercel's environment variables or a local `.env` that is never committed (`.gitignore` already excludes it). If one leaks, replace it in Vercel, redeploy, and update the extension (for the API key).
