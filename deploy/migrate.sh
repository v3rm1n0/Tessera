#!/usr/bin/env bash
# Safe schema migration: back up, rehearse the migrations on a copy of that backup, then migrate the
# real database. Run with sudo on the server; deploy/update.sh runs it from the new code.
#
#   deploy/migrate.sh [--check]
#
# --check stops after the rehearsal. The backup path is printed as "backup: <path>" on its own line.
set -euo pipefail
shopt -s inherit_errexit

usage() {
  cat <<'EOF'
Usage: deploy/migrate.sh [--check]

Takes a backup of the Tessera database, rehearses the pending migrations on a copy of it,
then applies them to the real database. If the real run fails, the service is stopped and
the backup is put back.

  --check   stop after the rehearsal (the real database is not changed)

Reads DATA_DIR and BACKUP_DIR from ${TESSERA_ENV_FILE:-/etc/tessera/env}.
EOF
}

step() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

check=false
for arg in "$@"; do
  case "$arg" in
    --check) check=true ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'error: unknown argument %s\n\n' "$arg" >&2; usage >&2; exit 2 ;;
  esac
done

# Prints the last value of $2 in the systemd EnvironmentFile $1. The file is parsed, never
# sourced: systemd values are not shell syntax (a "$" or a space in a password is fine there).
# Keep this function identical in deploy/migrate.sh and deploy/update.sh (a test compares them).
env_file_value() {
  local file="$1" key="$2" line name value found=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line#"${line%%[![:space:]]*}"}"
    if [[ -z "$line" || "$line" == '#'* || "$line" == ';'* || "$line" != *=* ]]; then continue; fi
    name="${line%%=*}"
    name="${name%"${name##*[![:space:]]}"}"
    if [[ "$name" != "$key" ]]; then continue; fi
    value="${line#*=}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    if [[ ${#value} -ge 2 && ( ( "$value" == '"'*'"' ) || ( "$value" == "'"*"'" ) ) ]]; then
      value="${value:1:${#value}-2}"
    fi
    found="$value"
  done <"$file"
  printf '%s' "$found"
}

# Values from the env file win over the caller's environment, as EnvironmentFile= does in the unit.
env_file="${TESSERA_ENV_FILE:-/etc/tessera/env}"
if [[ -e "$env_file" ]]; then
  [[ -r "$env_file" ]] || die "cannot read $env_file"
  file_value="$(env_file_value "$env_file" DATA_DIR)"
  DATA_DIR="${file_value:-${DATA_DIR:-}}"
  file_value="$(env_file_value "$env_file" BACKUP_DIR)"
  BACKUP_DIR="${file_value:-${BACKUP_DIR:-}}"
fi

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DATA_DIR="${DATA_DIR:-/var/lib/tessera}"
# with DynamicUser, /var/lib/tessera is a symlink into /var/lib/private
if [[ "$DATA_DIR" == /var/lib/tessera && -L "$DATA_DIR" && -d /var/lib/private/tessera ]]; then
  DATA_DIR=/var/lib/private/tessera
fi
BACKUP_DIR="${BACKUP_DIR:-$DATA_DIR/backups}"
export DATA_DIR BACKUP_DIR

db_file="$DATA_DIR/tessera.db"
[[ -f "$db_file" ]] || die "no database at $db_file"
[[ -f "$APP_DIR/server/migrate.js" ]] || die "no server/migrate.js in $APP_DIR"

rehearsal=""
trap 'if [[ -n "$rehearsal" ]]; then rm -rf "$rehearsal"; fi' EXIT

is_root=false
[[ "$(id -u)" -eq 0 ]] && is_root=true

step "backing up $db_file"
backup_dir_existed=true
[[ -d "$BACKUP_DIR" ]] || backup_dir_existed=false
backup="$(node "$APP_DIR/server/backup.js" "$BACKUP_DIR")"
[[ -f "$backup" ]] || die "backup.js did not report a backup file (got: $backup)"
# a backup taken with sudo must stay readable and prunable for the service user
if $is_root; then
  $backup_dir_existed || chown --reference="$DATA_DIR" "$BACKUP_DIR"
  chown --reference="$BACKUP_DIR" "$backup"
fi
echo "backup: $backup"

rehearsal="$(mktemp -d)"
cp "$backup" "$rehearsal/tessera.db"

step "checking for pending migrations"
pending="$(node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
const [dbFile, migrateJs] = process.argv.slice(1);
const { MIGRATIONS } = await import(pathToFileURL(migrateJs));
const db = new DatabaseSync(dbFile, { readOnly: true });
const tracked = db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get("table", "schema_migrations");
const done = new Set(tracked ? db.prepare("SELECT id FROM schema_migrations").all().map(r => r.id) : []);
db.close();
for (const m of MIGRATIONS) if (!done.has(m.id)) console.log(m.id);
' "$rehearsal/tessera.db" "$APP_DIR/server/migrate.js")"

if [[ -z "$pending" ]]; then
  echo "No pending migrations; the schema is up to date."
  exit 0
fi
echo "Migrations that will apply:"
printf '  %s\n' "${pending//$'\n'/$'\n  '}"

step "rehearsing the migrations on a copy of the backup"
DATA_DIR="$rehearsal" NODE_ENV=production node "$APP_DIR/server/migrate.js" \
  || die "the rehearsal failed; the real database was not touched (backup: $backup)"

if $check; then
  echo "Rehearsal passed (--check: the real database was not changed)."
  exit 0
fi

step "migrating $db_file"
if NODE_ENV=production node "$APP_DIR/server/migrate.js"; then
  if $is_root; then
    for file in "$db_file" "$db_file-wal" "$db_file-shm"; do
      if [[ -e "$file" ]]; then chown --reference="$DATA_DIR" "$file"; fi
    done
  fi
  echo "Migration done."
  exit 0
fi

printf 'error: the migration failed on the real database\n' >&2
if ! command -v systemctl >/dev/null; then
  printf 'No systemctl here, so nothing was restored. The backup is %s\n' "$backup" >&2
  exit 1
fi
step "stopping tessera and restoring $backup"
systemctl stop tessera
rm -f "$db_file-wal" "$db_file-shm"
cp "$backup" "$db_file"
chown --reference="$DATA_DIR" "$db_file"
chmod 600 "$db_file"
printf 'Restored the backup; tessera stays stopped until the cause is fixed.\n' >&2
exit 1
