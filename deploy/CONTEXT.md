# deploy/ - production unit

`tessera.service` is a systemd unit for Debian (Node.js >= 24, checkout in `/opt/tessera`, `DynamicUser`, database in `/var/lib/tessera`). Its header comment holds the install and upgrade steps; read that instead of a copy here.

## Inputs

Reference: [../README.md](../README.md) for migrations (`node server/migrate.js`) and owner recovery.

## Check

`systemd-analyze verify deploy/tessera.service` after any edit. Nix is for local development only and is not a deploy target.
