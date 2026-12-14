<div align="center">

<img src="public/icons/icon.svg" alt="Tessera admission token" width="112" height="112">

# Tessera

**Entry monitoring for events: roles, QR-code admission cards and a mobile scanner.**

[![CI](https://github.com/v3rm1n0/Tessera/actions/workflows/ci.yml/badge.svg)](https://github.com/v3rm1n0/Tessera/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/v3rm1n0/Tessera?sort=semver)](https://github.com/v3rm1n0/Tessera/releases)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A5%2024-5fa04e?logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue)](LICENSE)

</div>

Tessera is named after the *tessera*, a small token (clay, bone or metal) that
served in ancient Rome as proof of identity or admission: to a grain ration, the
theatre, the games, or as a badge of hospitality. The idea is the same here, in
digital form: a token that gets someone through the door.

## Highlights

- **Three roles, clear boundaries.** The Owner administers events and accounts, Event Admins
  run an event, Scanners admit people at the door.
- **Admission cards in the browser.** Design one card per event, then export a PNG ZIP or
  print-ready A4 PDF sheets for every code, with no server-side imaging.
- **Door-ready scanner.** Camera scanning with torch, wake lock and manual entry, plus an
  [offline queue](#offline-scan-queue) that uploads scans once the phone is back online.
- **Live dashboard.** Counters per section and subsection, capacity bars and per-day
  history, updated within about a second of a scan.
- **Capacity, validity windows and stations** enforced on the server, with voiding,
  revoking and an activity log.
- **Installable and bilingual.** A PWA with dark and light themes, German and English.
- **Small footprint.** Express and `node:sqlite`, a no-build vanilla-JS frontend and no
  native modules. It runs as one Node.js service under systemd.

## Stack and layout

| Area | What it is |
|---|---|
| Backend | Node.js 24+, Express, SQLite through the built-in `node:sqlite` |
| Frontend | Static single-page app in `public/`, served as-is, no bundler |
| Tooling | Bun installs packages and runs scripts; Nix (`flake.nix`) is for local development only |
| Target | Debian with a systemd unit; updates and rollbacks through `deploy/update.sh` |

```text
tessera/
├── server/    Express API, auth, SQLite access and migrations
├── public/    SPA: views, i18n, theme, service worker, vendored libraries
├── test/      node:test suites (API, migrations, rendering, i18n, theme)
├── deploy/    systemd units, update, migrate and backup scripts
├── scripts/   release and vendor tooling
└── data/      runtime database (git-ignored)
```

Each folder has a `CONTEXT.md` that describes its files and how to check changes, starting
from [AGENTS.md](AGENTS.md).

## Contents

- [Getting started](#getting-started) · [Configuration](#configuration)
- [How it works](#how-it-works) · [Roles and features](#roles-and-features) · [Door operations](#door-operations)
- [Theme & language](#theme--language)
- [Operations](#operations): [performance](#performance), [health check](#health-check), [backups](#backups), [releases and updates](#releases-and-updates), [owner password recovery](#owner-password-recovery)
- [API](#api-overview) · [Tests](#tests) · [License](#license)

## Getting started

```sh
nix develop          # or: nix shell nixpkgs#nodejs_24 nixpkgs#bun
bun install
bun start            # http://localhost:3000
```

Bun is only the package manager (install + script runner); the app itself
runs on Node.js (it relies on `node:sqlite`).

| Command | What it does |
|---|---|
| `bun start` | Starts the server (`node server/index.js`) |
| `bun run dev` | The same, restarting when files change |
| `bun run test` | Runs the tests |
| `bun run migrate` | Applies pending database migrations (see below) |
| `bun run backup` | Backs up the database (see *Backups*) |
| `bun run vendor` | Refreshes `public/vendor` from `node_modules` (see *Vendored libraries*) |
| `bun run release <patch\|minor\|major\|X.Y.Z> [--dry-run]` | Cuts a release (maintainer only, see *Releases and updates*) |
| `node server/reset-owner.js [password]` | Resets the owner password (see *Owner password recovery*) |

Nix is only used for local development (via `flake.nix`); it is **not** the
deployment target. Production deploys target Debian — see
`deploy/tessera.service` for a ready-to-use systemd unit (Node.js via
NodeSource, an `/opt/tessera` checkout, a dedicated system user via
`DynamicUser`, and a `StateDirectory` for the database). The first install
follows the steps in the unit's header; later versions are installed with
`deploy/update.sh` (see *Releases and updates*).

On first start an **owner account** is created and its credentials are
printed to the console (the password can be set via
`OWNER_PASSWORD=… bun start`; passwords must be at least 8 characters, which
also applies to every account created later). The database lives in `data/tessera.db`
(SQLite, via `node:sqlite` — no native modules required).

### Database migrations

The schema is managed through versioned, idempotent migrations in
`server/migrate.js` (table `schema_migrations`). The server applies any
pending migrations automatically on startup; to run them explicitly (e.g.
during a deploy):

```sh
bun run migrate                                       # locally
DATA_DIR=/var/lib/tessera node server/migrate.js    # on the server
```

The run is safe to repeat and also works against an already up-to-date
database (existing structures are skipped). On the server,
`sudo deploy/migrate.sh` is the safer way: it takes a backup and rehearses the
migrations on a copy first (see *Releases and updates*).

> **Camera:** browsers only allow camera access over HTTPS or `localhost`.
> For scanner phones on the LAN, put a TLS reverse proxy (e.g. Caddy) in
> front, or use a tunnel.

**Installing as an app:** over HTTPS (or on `localhost`) the browser offers to
install Tessera to the home screen (manifest + icons in `public/`). A service
worker (`public/sw.js`) keeps the app files in a cache: they open at once and are
refreshed in the background, so after an update the new version is used from the
second load on. Page loads go to the network first and fall back to the cached
shell when the network is down or does not answer within 4 seconds; the API is
never cached. A scan whose request does not get through is queued on the phone
and uploaded later (see *Offline scan queue*). When the server cannot be reached
while the app starts (or is reloaded) it shows a retry screen, stays signed in and
tries again every 5 seconds.

Add new files under `public/` to the list in `public/sw.js` (a test fails until you
do). The PNG icons are rendered from `public/icons/*.svg` (`icon-small.svg` is the simplified favicon variant and has no PNG):

```sh
nix shell nixpkgs#librsvg -c rsvg-convert -w 192 -h 192 public/icons/icon.svg -o public/icons/icon-192.png
# likewise icon.svg -> icon-512.png and icon-maskable.svg -> icon-maskable-512.png at 512 px
```

## Configuration

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | TCP port |
| `HOST` | all interfaces | Bind address. Set `127.0.0.1` when a reverse proxy on the same machine is the only entry point (the shipped systemd unit does). |
| `TRUST_PROXY` | off | Trust the proxy's `X-Forwarded-For` header: `loopback`, a hop count (`1`), or a subnet list. Needed behind a proxy so login throttling sees real client addresses (the unit sets `loopback`). |
| `DATA_DIR` | `./data` | Directory of the SQLite database |
| `OWNER_PASSWORD` | random | Password of the initial owner account (at least 8 characters) |
| `BACKUP_DIR` | `<DATA_DIR>/backups` | Where `server/backup.js` puts database backups |
| `NODE_ENV` | | `production` marks the session cookie `Secure` (HTTPS only) |

Sessions expire after 12 hours of inactivity; using the app extends them, so a
scanner that is in use all day stays signed in.

Failed logins are throttled for 15 minutes: 8 failures per client address and
username, with higher backstops of 40 per username (any address) and 200 per
address (any username), so one mistyped password or one busy venue network
cannot lock everybody out.

## How it works

1. Sign in as Owner → **Administration**: create an event (or copy one), create
   accounts, assign them.
2. As Event Admin: create sections (with color, and optionally a capacity and a
   validity window) and optionally subsections, add scanner stations if wanted,
   generate UUIDs per level (or import named codes from a sheet), design the
   admission card once and export the
   cards (all, or one section) as a PNG ZIP or print-ready PDF sheets, export
   UUIDs as Excel, set the reset time (default 00:00) and time zone.
3. Scanners open **Scan** on their phone: the camera scans (a torch button where
   the phone has one, the screen stays awake, and the camera restarts by itself
   when it was lost), feedback is:
   - **OK** (green) with the section's running scan number and the holder's name,
     if the code has one
   - **Duplicate** (orange) with the code, and who scanned it first and when
   - **Revoked** (purple) for a blocked code; nothing is recorded
   - **Full** when the section reached its capacity; nothing is recorded (see
     *Capacity limits*)
   - **Not yet valid** / **Expired** outside the validity window, with the time
     that applies; nothing is recorded (see *Validity windows*)
   - **Error** (red) for an unknown/invalid code
   - **Queued, not verified** when the request did not get through; the scan is
     kept on the phone and uploaded later (see *Offline scan queue*; a banner also
     shows while the device is offline)
   - **No connection** (grey) only on a device that cannot queue scans; nothing is
     recorded, scan again

   A bar above the buttons offers **Undo** for the last scan for a minute, and a
   code that will not scan can be typed in (keyboard button, see *Manual entry*).
   When the event has stations, the scanner picks theirs at the top.
4. **Dashboard**: section and scan counters (today), updated live, with a
   capacity bar for capped sections; clicking a section shows the double-scanned
   codes with their UUIDs.

Daily counters always cover the period since the last elapsed reset time —
the reset happens exactly at the configured time, without a cron job. The reset
time is read on the wall clock of the event's own **time zone** (set next to the
reset time; new events start in the server's zone), so a server running in UTC
resets a Berlin event at Berlin midnight. Days around daylight-saving changes
are 23 or 25 hours long. Changing the reset time or zone moves the current day
window (and a zone change also moves the validity windows), so the app asks for
confirmation.

Double-scan protection: the client ignores repeated reads of the same code
for 6 s; the server repeats the same OK response within 5 s instead of
counting it as a duplicate.

## Roles and features

| Role | Permissions |
|---|---|
| **Owner** | Administration only: create events (or copy an existing one), create Event Admin/Scanner accounts and assign them to events. **No** scanning and **no** dashboard. |
| **Event Admin** | Responsible for their assigned events: create sections (with color, capacity and validity window) and subsections, generate or import UUIDs, design and export admission cards, Excel export, manage the scanner stations, set the daily reset time. Also sees the dashboard/scanner. |
| **Scanner** | Scanning (with a station of their choice and an offline queue) + dashboard for the assigned events |

Sections, UUIDs and admission cards are managed **only** by the Event Admin —
the Owner has no access to those endpoints and lands directly in
Administration after login. The Owner creates accounts directly inside an
event (event tile → "+ Account") or assigns existing accounts to it.

**Section colors:** every section is automatically assigned a color from a
palette when created (or a custom one). It appears on the dashboard and is
the admission card's main color.

**Subsections:** sections can optionally have subsections (e.g. Security →
Entrance crew / Floor crew). In Administration each section appears as a
card that contains its subsections as nested cards — each level has its own
code counter and UUID generator. UUIDs are generated per level; the card
label and scan feedback then show "Section – Subsection". Deleting a
subsection deletes its codes (and their scan history) too; the confirmation
names the number of codes.

**Admission cards:** the admission card is designed **once per event** —
background image, title and text (with `**bold**`) are freely editable. A
single export generates a card for **every UUID of every section**:
composited in the browser on a `<canvas>` (using the section's main color,
a QR code and "Section – Subsection"), bundled as PNGs in a ZIP file — one
folder per section, one subfolder per subsection
(`Section/Subsection/uuid.png`). The server only stores the configuration
(no native image module, no server-side QR library needed).

Optionally (checkbox in the export) each folder is bundled with a
`UUIDs.xlsx` listing just that section's/subsection's UUIDs plus an empty
"Name (recipient)" column — so section and subsection leads can tick off who
received which UUID.

The export can be limited to one section or subsection (*Which cards*) and be
cancelled while it runs. Instead of single PNG files it can produce **print sheets**
(*Format* → a PDF with six cards per A4 page and a thin cut line around each). Every
card prints a short code under its QR code (see *Manual entry*). File names and the
Excel headers follow the interface language (`?lang=de|en` on the Excel endpoints;
anything else gives English).

**Archiving:** when an event is over, the Owner can archive it (and give it an
optional start and end date). An archived event is read-only: nothing is scanned
or changed any more, while the dashboard, history, scan log and exports stay
available. Archived events move out of the way in the event picker and can be
unarchived at any time.

**Passwords:** every user can change their own password (account menu → *Change
password*; other devices are signed out). The Owner can reset any account's
password (the form suggests a generated one to hand over), and new accounts get a
*Generate* button for the same. Passwords need at least 8 characters.

**Renaming:** the Owner can rename events and event admins can rename sections and
subsections (pencil next to the name); codes, scans and cards stay attached, and
scan labels pick up the new name immediately.

**Activity log:** administrative actions (accounts, events, event copies, assignments,
sections, subsections, stations, code generation and import, deletions, event settings)
are recorded with who did
them and shown to the Owner under Administration → Activity (`GET /api/admin/audit`).

**Holders and revoking:** a code can carry the holder's name (shown to the
scanner on every scan) and can be revoked, e.g. when a badge is lost. A
revoked code is refused with its own red "revoked" result and is not counted;
restoring it makes it valid again. Codes are searched by UUID fragment or name.
Names can also be imported: fill the "Name (recipient)" column of an exported
sheet (the Excel export, or the per-folder `UUIDs.xlsx` of the card export) and
upload it again (`POST /api/events/:id/holders`, Excel or CSV, German or English
headers, or simply a UUID column next to a name column).

**Manual entry:** every card prints a short code under the QR code (the first 12
hex digits of its UUID, e.g. `550E-8400-E29B`). When a QR code is damaged or the
camera will not read it, the scanner taps the keyboard button and types the short
code. `POST /api/scan` accepts a whole UUID or any start of at least 12 digits
(case, spaces and dashes are ignored). A start is only looked up among the
scanner's own events, and one that fits several codes is refused as ambiguous.

**Undoing a scan:** a scanner can take back their own scan for a minute after
making it (`POST /api/scans/:id/void`), event admins can void any scan of their
events. Voided scans stop counting everywhere, and the code can be scanned again;
scan numbers are never reused within a day. A duplicate result also shows who
scanned the code first.

On the dashboard every section with subsections also shows how far each
subsection is (scans today / codes issued).

**History:** the *History* view lists every event day (from one reset time to the
next, in the event's time zone) with its scan total, duplicates, the activity per
section and a bar chart of entries per hour — yesterday's numbers no longer
disappear at the reset.

**Codes view:** event admins find any code by UUID fragment or holder name,
filter by section or state, edit holder names inline, revoke or restore codes,
set a code's own validity window, open a code's scan history (and undo single
scans), import names from a sheet and import new codes (see *Bulk code import*).

**Scan log:** event admins get a searchable log of every scan (who, when, which
code, result, station, voided scans struck through), filterable by result, station
and event day, with an Excel export of exactly what is filtered
(`GET /api/events/:id/scans.xlsx`).

**Account switcher:** the area at the bottom of the sidebar lets several
accounts be logged in at once ("Add account") and switched between with a
click. Each account keeps its own session (bearer token).

## Door operations

### Capacity limits

A section can have a capacity: a hard cap on how many people it admits per event
day. The event admin sets it when creating the section or on the section's card in
Administration (empty means no limit). The count is the section's admitted scans
since the last reset (OK scans that were not voided, subsections included), the
same number the dashboard shows. Once it reaches the cap, a new code is refused with
a **Full** result that names the section and the count; nothing is recorded. A code
that was already admitted today still gets *Duplicate*, not *Full*. Voiding a scan
frees its place. The cap may be lowered below the current count; that only blocks
further entry. Two phones cannot both take the last place.

On the dashboard a capped section shows "admitted / capacity" with a bar, marked
*Almost full* from 90 % and *Full* at the cap. Sections without a cap look as before.
"Admitted" means admitted since the reset: Tessera has no check-out, so it does not
know how many people are inside right now.

### Validity windows

A section can have a validity window ("Valid from", "Valid until"), and a single
code can override either end (Codes view → code details; an empty field means "use
the section's"). Either end may be left open. A code scanned before its window is
refused as **Not yet valid**, one scanned after it as **Expired**; the scanner shows
the time that applies, and nothing is recorded. A revoked code is reported as revoked
first.

The times are wall-clock times in the event's time zone, like the reset time. "From"
is inclusive; "until" covers the whole minute (valid through HH:MM:59). Because the
times are read in the event's zone, changing that zone moves every window, and the
confirmation for a zone change says so. Copying an event does not copy windows (see
*Event copies*).

### Scanner stations

The event admin keeps a list of stations per event ("Gate A", "Side door") in
Administration. When an event has stations, the scanner shows a picker at the top;
the choice is remembered per event on that device, and "No station" is allowed. Each
scan stores its station, which shows in the scan log (with a filter), as a Station
column in the attendance Excel export, and as per-station entries per day in
*History*. A station that has scans cannot be deleted, only renamed.

A station is chosen by the scanner on their phone. It is not tied to the account or
the device and is not authenticated, so treat it as a label the scanner declares,
not as proof of which door someone came through.

### Offline scan queue

When a scan request does not get through (no network, or the server does not
answer), the scanner keeps the scan on the phone instead of dropping it. Only a
failed request is queued: any answer from the server, an error included, is shown as
it is. The queued scan shows as **Queued, not verified** (its own label and icon,
never green) with the code and the time it was captured, and a bar counts the scans
waiting to upload. A queued scan cannot be undone until it is uploaded.

The queue lives in the browser's IndexedDB, per signed-in user and per event, and
survives reloads. It is uploaded when the phone comes back online, when the scanner
is opened with scans waiting, after the next scan the server answers, and with the
*Sync now* button (`POST /api/scan/batch`, at most 200 per request). The capture time
is corrected by the difference between the phone's clock and the server's, measured
on the last answer the server gave. Each scan carries a random id, so a scan whose
answer was lost on the way is not counted twice.

The server decides each uploaded scan as if it were made at its capture time, in
capture order: windows, duplicates and the day boundary are read at that time.
Some consequences:

- When two phones scanned the same code while offline, the first scan to reach the
  server wins, even if the other was captured earlier. The later one comes back as a
  duplicate with who admitted the code first and when.
- Capacity applies at upload. The earliest captures get the remaining places; later
  ones come back as *Full* and are not recorded, although that person may already be
  through the door. The report tells the scanner to hand such entries to an event
  admin.
- A scan captured more than 5 minutes in the future, or more than 24 hours before the
  event's current reset boundary, is refused as stale and not recorded.

After an upload the scanner shows the count per outcome and lists everything that was
not admitted, with its capture time. Answered entries leave the queue. Entries whose
upload failed, or that the server failed to record (an internal error), stay queued
and are tried again. Signing out with queued scans asks for confirmation; the scans
stay on the device and upload when that account signs in there again. Another
account's queued scans are never uploaded under the wrong name.

Limits: the app itself needs the server to start, so a phone that is reloaded or
reopened while offline shows the retry screen and cannot scan until the server
answers again (the queue is kept). In a browser without IndexedDB (some private
modes) nothing can be queued; the scanner then says so and a failed scan shows
*No connection*, not recorded.

### Live dashboard

The dashboard updates within about a second of a scan, a void or a change to
sections, codes or stations. It keeps a server-sent event stream open
(`GET /api/events/:id/stream`, sent with the bearer token) that only says "something
changed", and refetches the dashboard on each ping (at most once a second). A line
under the dashboard says whether the live connection is up. When the stream drops,
the client reconnects with a growing pause (up to 30 s) and polls every 15 seconds in
the meantime. Streams are closed on sign-out, account switch, session expiry and when
the view is left. One account may hold at most 10 open streams.

The stream is not compressed and sends a comment every 25 seconds, so a reverse
proxy with the usual 60-second read timeout keeps it open; the response carries
`X-Accel-Buffering: no` for nginx. The changes are passed around inside the one
Node.js process. That matches the systemd unit; if Tessera is ever run as several
processes, this in-process bus (`server/live.js`) has to be replaced, or dashboards
only see the scans of their own process.

### Bulk code import

Event admins can create many named codes at once (Codes view → *Download template*,
*Import codes*). The template (`codes-template.xlsx`) has the columns Section,
Subsection, Name and UUID, and a second sheet listing the event's sections and
subsections. German headers work too, and so does the name column of the codes
export. Upload the filled-in sheet as .xlsx or as a CSV (UTF-8; comma, semicolon or
tab separated).

Each row creates one code in the named section (and subsection) with the name as its
holder. An empty UUID is generated; a given one must be a valid UUID. A UUID that
already exists in this event only gets its holder updated: the code is never moved,
and a row naming a different section or subsection for it is an error. A UUID of
another event is an error. Unknown section or subsection names are errors; nothing is
created on the fly.

The import is all-or-nothing: if any row is wrong, nothing is imported and the reply
lists up to 100 rows with their reasons (unknown section, invalid UUID, a UUID twice
in the file, …). At most 5000 rows and 2 MB per file. Names longer than 100
characters are cut. Archived events refuse the import. One activity log entry is
written per import.

### Event copies

The Owner can copy an event (event tile → *Copy*) to set up a recurring event. The
copy gets a new name and takes over the sections with their colors and capacities,
the subsections, the admission card (title, text, background), the reset time, the
time zone and the stations. The account assignments are copied only when asked
(off by default). Codes, holders, scans, the start and end dates and the archived
state are not copied; a copy of an archived event is active. Validity windows are not
copied either, because they are fixed dates; set them again in the copy (the
confirmation says so).

## Theme & language

Dark, light or system theme, and German/English language, are both
auto-detected on first load (system color scheme resp. browser language)
and can be switched at any time — on the login screen and in the
account-switcher menu. Preferences are stored per browser and apply
instantly, without a page reload.

## Operations

### Performance

Text-like responses above 1 KB (scripts, styles, JSON lists) are gzip-compressed (`compression`);
files that are compressed already (xlsx, png, woff2) are not. Fonts are cached by browsers for a week
and the vendored scripts for a day; the app's own files are revalidated on every load.

### Vendored libraries

`public/vendor/` holds the browser copies of jsQR, JSZip and qrcode-generator (the app has no
build step). They are copied from `node_modules`: after `bun update` run `bun run vendor` to refresh
them; `bun run vendor -- --check` only reports. The test suite fails when a copy has drifted.

### Health check

`GET /healthz` needs no login and answers `{"status":"ok","version":"…","uptime":<seconds>}` (HTTP 200, never
cached), or `{"status":"error"}` with HTTP 503 when the database does not answer a query. Point a
load balancer or uptime monitor at it, e.g. `curl -fsS http://127.0.0.1:3000/healthz`.

### Backups

`bun run backup` (or `node server/backup.js [dir] [--keep N]`) copies the database while the
app keeps running, as `tessera-YYYYMMDD-HHMMSS.db` (UTC) into `dir`, else `$BACKUP_DIR`, else
`<DATA_DIR>/backups`, and keeps the newest `N` (default 14) of those files; nothing else in the
folder is touched. The copy is one consistent snapshot even while scans are being recorded, is
checked with `PRAGMA integrity_check` before it replaces anything, and is private (folder 0700,
file 0600). Under systemd, `deploy/tessera-backup.timer` runs it every night at 03:30 (see the
header of `deploy/tessera-backup.service` for installation and for restoring); copy the files off
the machine as well, a backup on the same disk does not survive losing the disk.

### Releases and updates

**Cutting a release** (maintainer, on their own machine, not on the server):

```sh
bun run release patch --dry-run   # checks, install and tests only; prints the rest
bun run release minor             # or: patch, major, X.Y.Z
```

`scripts/release.sh` refuses unless the checkout is on `main`, the working tree is
clean, `main` matches `origin/main`, the new version is greater than the one in
`package.json` and the tag `vX.Y.Z` exists neither locally nor on `origin`. It runs
`bun install --frozen-lockfile` and `bun run test`, writes the version into
`package.json`, commits `chore: bump version to X.Y.Z`, tags `vX.Y.Z`, shows what it is
about to push and asks. With `y` it pushes `main` and the tag together; any other answer
removes the commit and the tag again. The tag starts `.github/workflows/release.yml`,
which runs the tests again and publishes the GitHub release.

**Updating a server** (Debian, run with `sudo`):

```sh
sudo /opt/tessera/deploy/update.sh               # the latest GitHub release
sudo /opt/tessera/deploy/update.sh v1.7.0        # a given release; --force reinstalls the same version
sudo /opt/tessera/deploy/update.sh --rollback    # back to the previous version and database
```

`deploy/update.sh` needs no git on the server; it works with the release tarballs. It
stops early when that version is already installed (unless `--force`). Otherwise it
downloads the release into `/opt/tessera.new`, runs
`bun install --frozen-lockfile --production` there, stops `tessera`, moves
`/opt/tessera` to `/opt/tessera.prev` and the new copy into its place, and runs the new
`deploy/migrate.sh`. If the migration fails, the old version is put back and started.
Then it copies changed unit files (`tessera.service`, and the backup units where they are
installed), runs `systemctl daemon-reload`, starts `tessera` and waits up to 30 seconds for
`/healthz` (on 127.0.0.1, or the `HOST` from the env file, and its `PORT`; set
`TESSERA_HEALTH_URL` to use another address). When the new version is not healthy, it
puts the old code back and restores the database backup taken just before the
migration.

Exactly one previous version is kept. `--rollback` asks first, then swaps
`/opt/tessera.prev` back in and restores the database backup taken before the last
update: everything recorded since that update is lost. It works once per update; a
second `--rollback` finds no backup and refuses.

**Migrating on its own:** `sudo /opt/tessera/deploy/migrate.sh [--check]` takes a backup
with `server/backup.js` (printed as `backup: <path>`), lists the pending migrations (and
stops when there are none), rehearses them on a copy of that backup in a temporary
folder, and only then migrates the real database. If the real run fails, it stops
`tessera`, puts the backup back and leaves the service stopped until the cause is
fixed. `--check` stops after the rehearsal and leaves the real database alone. Use it
after a manual copy of the code, or to see what a release would apply. It does not stop
the service while it migrates.

Both server scripts read `DATA_DIR` and `BACKUP_DIR` (and `update.sh` also `HOST` and
`PORT`) from `/etc/tessera/env`, the file the unit reads, so they work on the same
database as the running service; `TESSERA_ENV_FILE` points them at another file. The
file is parsed, not run as a shell script. With `DynamicUser`, they follow
`/var/lib/tessera` into `/var/lib/private/tessera`.

The first install still follows the rsync steps in the header of
`deploy/tessera.service`. A server installed before these scripts existed has no
`deploy/update.sh` yet: copy it once from the new release and run that copy, for
example:

```sh
curl -fsSLo /tmp/update.sh https://raw.githubusercontent.com/v3rm1n0/Tessera/v1.7.0/deploy/update.sh
sudo bash /tmp/update.sh v1.7.0
```

From then on the installed copy in `/opt/tessera/deploy/` is used.

### Owner password recovery

The credentials are only printed on the very first start (on the server:
`journalctl -u tessera | grep -A3 'Owner account'`). Reset at any time
with:

```sh
node server/reset-owner.js [new-password]                # locally
DATA_DIR=/var/lib/tessera node server/reset-owner.js   # on the server (sudo)
```

Without an argument a random password is generated and printed. Existing
owner sessions are logged out in the process.

## API (overview)

```
POST   /api/login | /api/logout      GET /api/me
POST   /api/admin/users              GET/DELETE likewise             (Owner)
POST   /api/admin/events             POST /api/admin/events/:id/assignments
POST   /api/admin/events/:id/users   create account + assign         (Owner)
DELETE /api/admin/events/:id/assignments/:userId   take an account off an event   (Owner)
GET    /api/admin/audit              ?before=&limit=   activity log, newest first (Owner)
PATCH  /api/admin/users/:id          { password }                    (Owner) reset a password
POST   /api/me/password              { current, next }               any user, changes own password
PATCH  /api/admin/events/:id         { name?, start_date?, end_date?, archived? }    (Owner)
POST   /api/admin/events/:id/clone   { name, copy_assignments? }  copy the structure into a new event (Owner)
PATCH  /api/events/:id               { reset_time?: "HH:MM", timezone?: "Europe/Berlin" }  (Event Admin)
POST   /api/events/:id/sections      { name, color?, capacity?, valid_from?, valid_until? }
PATCH  /api/sections/:id             { name?, color?, capacity?, valid_from?, valid_until? }
                                     capacity: integer >= 1 or null; windows: "YYYY-MM-DDTHH:MM" or null
PATCH  /api/subsections/:id          { name }
POST   /api/sections/:id/subsections { name }
GET/DELETE subsections likewise
POST   /api/sections/:id/tickets     { count: n, subsection_id? }
GET    /api/sections/:id/tickets     GET /api/events/:id/tickets.xlsx?lang=de|en
GET    /api/events/:id/tickets       ?q=&section=&subsection=&status=&limit=&offset=   (Event Admin)
PATCH  /api/tickets/:uuid            { holder?, revoked?, valid_from?, valid_until? }  (Event Admin)
POST   /api/events/:id/holders       raw .xlsx or .csv body, fills in holder names    (Event Admin)
GET    /api/events/:id/codes-template.xlsx   ?lang=de|en   sheet for the code import  (Event Admin)
POST   /api/events/:id/codes/import  raw .xlsx or .csv body, all-or-nothing          (Event Admin)
GET    /api/events/:id/stations      (event roles)    POST { name }                  (Event Admin)
PATCH  /api/stations/:id             { name }         DELETE likewise                (Event Admin)
POST   /api/scans/:id/void           take back a scan (own scan within 60 s; admins: any)
GET    /api/events/:id/card          PUT { title, text }             (once per event; GET also lists the exportable `groups`)
POST/GET/DELETE /api/events/:id/card/backdrop   (image upload, raw)
GET    /api/events/:id/card/tickets  flat list for the export, with section and subsection ids
GET    /api/events/:id/card/xlsx     ?lang=de|en   one code list per folder (base64 xlsx) for the ZIP export
GET    /api/events/:id/dashboard     GET /api/sections/:id/doubles   (event roles)
GET    /api/events/:id/stream        server-sent events, "changed" pings for the dashboard (event roles)
GET    /api/events/:id/history       per-day totals, sections, stations and hourly throughput (event roles)
GET    /api/events/:id/scans         ?limit=&before=&result=&station=&q=&day=         (Event Admin) scan log
GET    /api/events/:id/scans.xlsx    ?day=&result=&station=&q=&lang=de|en             (Event Admin) attendance sheet
                                     station: a station id, or "none" for scans without one
GET    /api/tickets/:code            full uuid or its first 12+ hex digits            (Event Admin) code + scan history
POST   /api/scan                     { code, client_id?, station_id? }  code: a whole uuid or its first 12+ hex digits  (event roles)
POST   /api/scan/batch               { scans: [{ code, scanned_at, client_id, station_id? }] }  up to 200 queued scans (event roles)
GET    /healthz                      no login: { status, version, uptime }, 503 when the database fails
```

Errors are JSON of the form `{ "error": "<English text>", "code": "<CODE>" }`; the
web UI translates the `code` into the selected language.

Downloads and the card background are fetched with the bearer token and handed
to the browser from an in-memory blob, so the token never appears in a URL; all
calls authenticate via the bearer token or the session cookie.

## Tests

```sh
bun run test
```

The same command runs in CI (`.github/workflows/ci.yml`) on every push to `main` and on
pull requests, and a release (a `v*` tag, made with `bun run release`) is only created
after it passed.

## License

Copyright © 2026 V3RM1N.

Tessera is **source-available**, not open source: it is licensed under the
[PolyForm Noncommercial License 1.0.0](LICENSE). You may use, modify and share
it for **any noncommercial purpose** (personal, charitable, educational,
research, government). **Commercial use requires a separate license** — contact
the copyright holder to arrange one.
