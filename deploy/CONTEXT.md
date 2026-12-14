# deploy/ - production unit and server scripts

`tessera.service` is a systemd unit for Debian (Node.js >= 24, checkout in `/opt/tessera`, `DynamicUser`, database in `/var/lib/tessera`). Its header comment holds the install and upgrade steps; read that instead of a copy here.

## Inputs

Reference: [../README.md](../README.md) for migrations (`node server/migrate.js`) and owner recovery.

## Layout

| File | Job |
|---|---|
| `tessera.service` | the app unit; first install is the rsync steps in its header |
| `tessera-backup.service`, `.timer` | nightly backup; the header holds the manual restore steps |
| `update.sh` | `sudo deploy/update.sh [vX.Y.Z] [--force]`: installs a GitHub release (default: the latest) into `/opt/tessera`, keeps the old copy as `/opt/tessera.prev`, migrates, refreshes the units, checks `/healthz`, rolls back on failure. `--rollback` swaps `.prev` back in and restores the pre-update backup |
| `migrate.sh` | safe schema migration: backup, rehearsal on a copy, real run, restore on failure. `sudo deploy/migrate.sh [--check]` on its own; `--check` stops after the rehearsal |

## Process

- Releases come from the maintainer's machine, not the server: `bun run release [--dry-run] <patch|minor|major|X.Y.Z>` (`scripts/release.sh`) checks a clean `main` in sync with `origin`, runs the install and the tests, bumps `package.json`, commits, tags `vX.Y.Z` and pushes after a `y`. The tag starts `.github/workflows/release.yml`; `update.sh` installs what it publishes.
- The deploy scripts read `DATA_DIR` and `BACKUP_DIR` from `/etc/tessera/env` (override the file with `TESSERA_ENV_FILE`), so they match the running service, and follow `/var/lib/tessera` into `/var/lib/private/tessera`.
- First install: the rsync steps in `tessera.service`. Every later version: `update.sh`, which needs no git on the server (it uses release tarballs). An install older than `update.sh` gets it once by hand: copy `deploy/update.sh` from the new release and run that copy. Use `migrate.sh` on its own after a manual copy, or with `--check` to see what a release would apply.
- `update.sh` keeps exactly one previous version and writes the backup path to `/opt/tessera.prev/.pre-update-backup`; a second `--rollback` finds none and refuses. The health URL is `http://127.0.0.1:$PORT/healthz` unless `TESSERA_HEALTH_URL` is set.
- `migrate.sh` prints `backup: <path>` on its own line. When the real run fails it stops `tessera`, puts that backup back and leaves the service stopped.

## Check

`systemd-analyze verify deploy/tessera.service` after any edit to a unit, `nix run nixpkgs#shellcheck -- scripts/*.sh deploy/*.sh` after any edit to a script, and `node --test test/ops-scripts.test.mjs`. Nix is for local development only and is not a deploy target.
