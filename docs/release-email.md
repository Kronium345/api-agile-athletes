# Release / “what's new” emails

Manual product-update emails to subscribed MongoDB users, using the same Nodemailer setup as the welcome email.

## Prerequisites

- `EMAIL_USER` + `EMAIL_APP_PASSWORD` (and optional `EMAIL_FROM`)
- `MONGO_URI` / `MONGO_DB_NAME` (unless using `--to` only)
- Optional store links in `.env`:

```env
APP_STORE_URL=https://apps.apple.com/app/idXXXXXXXX
PLAY_STORE_URL=https://play.google.com/store/apps/details?id=com.oqagileathletes.app
# Optional badge images (HTTPS)
# APP_STORE_BADGE_URL=
# PLAY_STORE_BADGE_URL=
WELCOME_EMAIL_LOGO_URL=https://agile-athletes.expo.app/email/welcome-header.png
```

## Commands

```bash
# List who would receive mail (no sends)
npm run email:release -- --dry-run

# Cap the list while testing
npm run email:release -- --dry-run --limit 10

# Smoke-test one inbox
npm run email:release -- --to you@example.com --version 1.4.0

# Send to all subscribed users
npm run email:release -- --version 1.4.0
```

Recipients: users with a non-empty `email` and `emailSubscription !== false`.

## Features copy

Edit `DEFAULT_RELEASE_FEATURES` in `utils/releaseEmail.ts` before each campaign (trainer profiles, food tracker, etc.).

## Notes

- Gmail app passwords are fine for small batches; use `--delay-ms` (default 400) to pace sends.
- This is a **manual** ops command — do not wire it to every Expo commit.
- Future automation (EAS Submit → Action → this script) is sketched in `docs/devops-portfolio-roadmap.md`.
