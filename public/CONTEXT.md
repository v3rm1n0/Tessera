# public/ - static single-page frontend

Served unchanged by `server/index.js`. No build, no bundler; ES modules load directly in the browser.

## Inputs

Working: `/api/*` responses via `js/api.js`.
Reference: [../README.md](../README.md) (theme, language, admission cards), `css/app.css` (design tokens, neutral Astryx palette).

## Layout

| Path | Job |
|---|---|
| `index.html` | shell; loads `js/theme-init.js` first to avoid a theme flash |
| `js/app.js` | state, routing, sidebar, account switcher |
| `js/api.js`, `js/session.js` | fetch wrapper with bearer token; multi-account sessions in localStorage |
| `js/views/` | one file per screen: login, dashboard, section, scanner, admin, card editor |
| `js/card-render.js` | canvas compositing of admission cards for the PNG ZIP export |
| `js/i18n.js` | German and English strings, one table; every UI text goes through `t()` |
| `js/theme.js`, `js/settings.js` | dark, light, system theme and the language/theme controls |
| `css/`, `fonts/` | styles and the Figtree webfonts |
| `vendor/` | copied third-party libs (jsQR, JSZip, qrcode-generator); regenerate from `node_modules`, never hand-edit |

## Process

- New user-visible text: add the key to both languages in `js/i18n.js`.
- New screen: a `render*` function in `js/views/`, wired in `app.js`'s `route()`.
- The CSP forbids inline scripts and remote origins; keep it that way.

## Outputs

DOM and canvas output only. Nothing is persisted except localStorage keys prefixed `tessera_`.

## Check

`bun run test`: `frontend-syntax`, `i18n`, `theme` and `card-render` suites. Views cannot be imported under Node, so a UI change also runs `bun run test:browser` (see [../test/CONTEXT.md](../test/CONTEXT.md)) and needs a manual look.
