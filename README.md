# My Email

A simple, large-print email app for Windows that shows a Gmail mailbox in a familiar Outlook-style layout:
menu across the top, folders on the left, email list in the middle, reading pane on the right.
It does only what is needed: read, reply, forward, write, attachments, folders, search, print,
mark unread, delete with "Put it back", and in-app updates.

## How it works
- Electron app (`src/main` is the app's engine, `src/renderer` is the screen).
- Talks to Gmail directly (Gmail API, `gmail.modify` scope: it can never permanently delete mail).
- Google sign-in happens once in the browser; the sign-in is kept encrypted by Windows on the laptop.
- Updates come from this repo's GitHub Releases; the app shows "Install now" when one is ready.
- Hidden settings page for the helper: **Ctrl + Shift + S** (choose "Who is it from?" people, hide folders).

## Tests
- `npm test` runs unit tests.
- `xvfb-run -a node test/e2e.js` (or `node test/e2e.js` on Windows) runs the whole app against a fake Gmail (`test/mock-gmail.js`).
- `test/e2e-real.js` runs against a real Gmail account given a token; it only sends to the account itself,
  only touches emails tagged with the run's tag, and moves them to the Bin afterwards.
- GitHub Actions builds the Windows installer, installs it, and runs the same test on the installed app.

## Releasing a new version
1. Change `version` in `package.json` (e.g. `1.0.1`) and push to `main`.
2. The Release workflow sees the new version, builds the installer, and publishes release `v1.0.1`
   (it creates the tag itself). Installed copies then offer the update.

Needs repository secrets `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (a Google Cloud "Desktop app" OAuth client).
