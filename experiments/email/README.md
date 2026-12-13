# Email delivery (frozen)

Email delivery was frozen on 2026-12-13: it is no longer documented or offered,
and the website bundle no longer ships the Resend client.

The backend code is unchanged and dormant in `src/dailydigest/email_send.py`,
`email_render.py` (also renders the local HTML preview) and `inbound.py`. It
sends only when `RESEND_API_KEY` and `DIGEST_TO` are set in `.env`, so existing
installs without those keys behave exactly as before. `domain-setup.md` here is
the former setup guide.
