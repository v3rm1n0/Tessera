# server/ - API, auth, database

Express app exported by `createApp()` in `index.js`; started directly only when run as the entry script.

## Inputs

Working: the request (bearer token or session cookie), the SQLite file at `$DATA_DIR/tessera.db` (`:memory:` when `NODE_ENV=test`).
Reference: [../README.md](../README.md) for roles and the API overview.

## Layout

| File | Job |
|---|---|
| `index.js` | app wiring, CSP and security headers, static serving, SPA fallback |
| `db.js` | connection, owner seeding, password hashing, section colors, daily reset boundary |
| `auth.js` | sessions, `requireAuth`, `requireRole`, event and section access guards |
| `migrate.js` | versioned idempotent migrations (`001`-`004`), run on every start |
| `reset-owner.js` | CLI: reset the owner password |
| `routes/auth.js` | login, logout, `/me` |
| `routes/admin.js` | Owner only: users, events, assignments |
| `routes/events.js` | Event Admin: sections, subsections, UUIDs, admission card, Excel export |
| `routes/dashboard.js` | counters and doubles for event roles |
| `routes/scan.js` | `POST /api/scan`, scan void |
| `scan-decision.js` | `decideScan`: the order of checks for one scan, and its insert |
| `checks/` | capacity, validity window and station hooks used by `decideScan` and the section routes |
| `live.js` | in-process bus: `notifyEvent`, `subscribe` |

## Process

- A new route goes in the router for its role; guard it with `requireRole` plus `requireEventAccess` or `requireSectionAccess`.
- A schema change is a new entry appended to the list in `migrate.js`. Old entries stay untouched.
- Scripts that touch the database take `DATA_DIR`; never point them at `data/`.

## Outputs

JSON responses, `.xlsx` downloads, and rows in SQLite. Nothing is written to disk besides the database.

## Check

`bun run test` passes, in particular `test/api.test.mjs` (permissions per role) and `test/migrate.test.mjs`.
