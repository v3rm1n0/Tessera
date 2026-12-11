# Tessera

Entry-monitoring web app (roles, QR codes, mobile scanner, admission cards). Express + `node:sqlite` backend, no-build vanilla-JS frontend. What leaves the repo: a Node.js service run under systemd on Debian.

## Where things live

| Folder | What it holds |
|---|---|
| [server/](server/CONTEXT.md) | Express API, auth, SQLite access, migrations |
| [public/](public/CONTEXT.md) | static SPA served as-is: views, i18n, theme, vendored libs |
| [test/](test/CONTEXT.md) | `node:test` suites: API, migrations, rendering, i18n, theme |
| [deploy/](deploy/CONTEXT.md) | systemd unit for the Debian target |
| `data/` | runtime SQLite database, git-ignored, never open it |
| `docs/`, `.superpowers/` | local design notes and agent scratch, git-ignored, never commit |

Product facts (roles, flow, API overview, recovery, license) live in [README.md](README.md). They are not repeated here.

## Route by task

| If | Go to | Then |
|---|---|---|
| changing an endpoint or permission | [server/CONTEXT.md](server/CONTEXT.md) | `bun run test` |
| changing the schema | [server/CONTEXT.md](server/CONTEXT.md), migrations section | add a migration, never edit an old one |
| changing UI, text or theme | [public/CONTEXT.md](public/CONTEXT.md) | `bun run test` |
| adding or fixing a test | [test/CONTEXT.md](test/CONTEXT.md) | run the single file first |
| deploying or upgrading | [deploy/CONTEXT.md](deploy/CONTEXT.md) | |
| status of the repo | `git status`, `git log --oneline` | nothing else tracks status |

## Rules that apply everywhere

- Bun installs packages and runs scripts; the app runs on Node.js >= 24.
- Never import `server/db.js` or start the app without `DATA_DIR` or `NODE_ENV=test` set: it opens `data/tessera.db`.
- No build step, no bundler: files in `public/` are what the browser gets.
- Commits are atomic and conventional, with no description body.
