# deploy/ - production unit and server scripts

`tessera.service` is a systemd unit for Debian (Node.js >= 24, checkout in `/opt/tessera`, `DynamicUser`, database in `/var/lib/tessera`). Its header comment holds the install and upgrade steps; read that instead of a copy here.

## Inputs

Reference: [../README.md](../README.md) for migrations (`node server/migrate.js`) and owner recovery.

## Layout

| File | Job |
|---|---|
| `tessera.service` | the app unit; first install is the rsync steps in its header |
| `tessera-backup.service`, `.timer` | nightly backup; the header holds the manual restore steps |
| `migrate.sh` | safe schema migration: backup, rehearsal on a copy, real run, restore on failure. `sudo deploy/migrate.sh [--check]` on its own; `--check` stops after the rehearsal |

## Process

- The scripts read `DATA_DIR` and `BACKUP_DIR` from `/etc/tessera/env` (override the file with `TESSERA_ENV_FILE`), so they match the running service, and follow `/var/lib/tessera` into `/var/lib/private/tessera`.
- `migrate.sh` prints `backup: <path>` on its own line. When the real run fails it stops `tessera`, puts that backup back and leaves the service stopped.

## Check

`systemd-analyze verify deploy/tessera.service` after any edit to a unit, `nix run nixpkgs#shellcheck -- deploy/*.sh` after any edit to a script, and `node --test test/ops-scripts.test.mjs`. Nix is for local development only and is not a deploy target.
