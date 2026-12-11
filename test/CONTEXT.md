# test/ - node:test suites

## Inputs

Reference: the code under test in [../server/](../server/CONTEXT.md) and [../public/](../public/CONTEXT.md).

## Layout

| File | Covers |
|---|---|
| `api.test.mjs` | full API against an in-memory database, per-role permissions, scan logic |
| `migrate.test.mjs` | migrations apply once, repeat safely, and upgrade an old database |
| `card-render.test.mjs` | canvas card drawing, QR matrix, contrast color, bold markers |
| `i18n.test.mjs` | German and English tables have the same keys |
| `theme.test.mjs` | theme resolution |
| `frontend-syntax.test.mjs` | `node --check` over every file in `public/js/` |
| `browser/ui-check.mjs` | every screen in headless Chromium on a phone and a desktop: console errors, sideways scrolling, fields under 16px, small tap targets, the menu drawer. Not run by `bun run test` |

## Process

- Set `NODE_ENV=test` before the first import of `server/db.js` (see the top of `api.test.mjs`), so the real database is never opened.
- `bun run test:browser` runs the browser check (CI does it in its own job). On NixOS use `nix run .#browser-check` (brings its own Chromium). Elsewhere it needs Chromium: `bunx playwright-core install chromium`, or set `CHROMIUM_PATH` to an existing binary.
- Run one file with `node --test test/<name>.test.mjs`, the full set with `bun run test`.

## Outputs

Pass or fail on stdout. No files are written.

## Check

The full run is green before any commit.
