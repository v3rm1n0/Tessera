#!/usr/bin/env bash
# Updates a Debian install to a GitHub release (default: the latest), with a schema migration
# through deploy/migrate.sh and a rollback when the migration or the health check fails.
set -euo pipefail
shopt -s inherit_errexit

usage() {
  cat <<'EOF'
Usage: deploy/update.sh [vX.Y.Z] [--force]
       deploy/update.sh --rollback

Run with sudo. Without a tag the latest GitHub release is installed.

  --force      reinstall even if that version is already installed
  --rollback   put the previous version back and restore the database backup
               taken before the last update (scans since then are lost)
  -h, --help   show this help

Environment: TESSERA_REPO (default v3rm1n0/Tessera), INSTALL_DIR (default /opt/tessera),
UNIT_DIR (default /etc/systemd/system), TESSERA_ENV_FILE (default /etc/tessera/env),
TESSERA_HEALTH_URL (default http://127.0.0.1:$PORT/healthz, HOST and PORT from the env file,
PORT 3000 otherwise).
EOF
}

step() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
usage_error() { printf 'error: %s\n\n' "$*" >&2; usage >&2; exit 2; }

TAG_PATTERN='^v[0-9]+\.[0-9]+\.[0-9]+$'
UNITS=(tessera.service tessera-backup.service tessera-backup.timer)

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

# Prints a variable from the env file the service reads, or nothing (main checks it is readable).
env_value() {
  if [[ -e "$ENV_FILE" ]]; then env_file_value "$ENV_FILE" "$1"; fi
}

data_dir() {
  local dir
  dir="$(env_value DATA_DIR)"
  dir="${dir:-/var/lib/tessera}"
  if [[ "$dir" == /var/lib/tessera && -L "$dir" && -d /var/lib/private/tessera ]]; then
    dir=/var/lib/private/tessera
  fi
  printf '%s' "$dir"
}

version_of() { node -p 'require(process.argv[1]).version' "$1/package.json"; }

# The current install and the previous one trade places (used by every kind of rollback).
swap_in_prev() {
  local parked="$INSTALL_DIR.swap"
  if [[ -e "$INSTALL_DIR" ]]; then mv "$INSTALL_DIR" "$parked"; fi
  mv "$PREV" "$INSTALL_DIR"
  if [[ -e "$parked" ]]; then mv "$parked" "$PREV"; fi
}

restore_db() {
  local backup="$1" dir
  dir="$(data_dir)"
  step "restoring the database from $backup"
  rm -f "$dir/tessera.db-wal" "$dir/tessera.db-shm"
  cp "$backup" "$dir/tessera.db"
  chown --reference="$dir" "$dir/tessera.db"
  chmod 600 "$dir/tessera.db"
}

sync_units() {
  local unit src dst
  for unit in "${UNITS[@]}"; do
    src="$INSTALL_DIR/deploy/$unit"
    dst="$UNIT_DIR/$unit"
    [[ -f "$src" ]] || continue
    # the backup units are optional: only refresh them where they are installed
    [[ "$unit" == tessera.service || -f "$dst" ]] || continue
    if ! cmp -s "$src" "$dst"; then
      step "installing $unit"
      cp "$src" "$dst"
    fi
  done
  systemctl daemon-reload
}

healthy() {
  local url i
  url="${TESSERA_HEALTH_URL:-http://$(host):$(port)/healthz}"
  step "waiting up to 30 s for $url"
  for ((i = 0; i < 30; i++)); do
    if curl -fsS --max-time 2 -o /dev/null "$url" 2>/dev/null; then
      echo "healthy"
      return 0
    fi
    sleep 1
  done
  return 1
}

host() {
  local value
  value="$(env_value HOST)"
  case "$value" in
    ''|0.0.0.0|::) printf '127.0.0.1' ;;
    *) printf '%s' "$value" ;;
  esac
}

port() {
  local value
  value="$(env_value PORT)"
  printf '%s' "${value:-3000}"
}

start_service() {
  step "starting tessera"
  systemctl start tessera || true
}

latest_tag() {
  local json
  json="$(curl -fsSL -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/$TESSERA_REPO/releases/latest")" \
    || die "could not read the latest release of $TESSERA_REPO"
  node -e '
    let text = "";
    process.stdin.on("data", chunk => text += chunk).on("end", () => {
      process.stdout.write(String(JSON.parse(text).tag_name ?? ""));
    });' <<<"$json"
}

staging=""

update() {
  local tag="$1" force="$2" target installed tarball log backup

  if [[ -z "$tag" ]]; then
    step "looking up the latest release of $TESSERA_REPO"
    tag="$(latest_tag)"
  fi
  [[ "$tag" =~ $TAG_PATTERN ]] || die "the release tag '$tag' does not look like vX.Y.Z"
  target="${tag#v}"

  if [[ ! -e "$INSTALL_DIR" && -e "$PREV" ]]; then
    die "$INSTALL_DIR is missing but $PREV exists: an earlier update stopped half-way; run --rollback"
  fi
  [[ -f "$INSTALL_DIR/package.json" ]] \
    || die "no install in $INSTALL_DIR; the first install follows the steps in deploy/tessera.service"
  installed="$(version_of "$INSTALL_DIR")"
  if [[ "$installed" == "$target" && "$force" != true ]]; then
    echo "Tessera $installed is already installed; use --force to install it again."
    exit 0
  fi
  echo "installed: $installed, target: $target"

  step "downloading $tag into $NEW"
  rm -rf "$NEW"
  staging="$NEW"
  mkdir -p "$NEW"
  tarball="$NEW/.release.tar.gz"
  curl -fsSL -o "$tarball" "https://github.com/$TESSERA_REPO/archive/refs/tags/$tag.tar.gz"
  tar -xzf "$tarball" -C "$NEW" --strip-components=1 --no-same-owner
  rm -f "$tarball"
  [[ "$(version_of "$NEW")" == "$target" ]] || die "the $tag tarball does not hold version $target"
  [[ -f "$NEW/deploy/migrate.sh" ]] || die "$tag has no deploy/migrate.sh; update.sh cannot install it"

  step "installing dependencies"
  (cd "$NEW" && bun install --frozen-lockfile --production)

  step "stopping tessera and switching $INSTALL_DIR to $target"
  systemctl stop tessera
  rm -rf "$PREV"
  mv "$INSTALL_DIR" "$PREV"
  mv "$NEW" "$INSTALL_DIR"
  staging=""

  step "migrating the database"
  log="$(mktemp)"
  if bash "$INSTALL_DIR/deploy/migrate.sh" 2>&1 | tee "$log"; then
    backup="$(sed -n 's/^backup: //p' "$log" | tail -n 1)"
  else
    backup=""
  fi
  rm -f "$log"
  if [[ -z "$backup" || ! -f "$backup" ]]; then
    step "the migration failed: putting $installed back"
    swap_in_prev
    start_service
    healthy || die "update to $target failed in the migration, and $installed is not healthy; see journalctl -u tessera"
    die "update to $target failed in the migration; $installed is running again"
  fi
  printf '%s\n' "$backup" >"$PREV/.pre-update-backup"

  step "refreshing the systemd units"
  sync_units
  start_service
  if healthy; then
    echo "Updated Tessera from $installed to $target (pre-update backup: $backup)."
    return 0
  fi

  step "tessera $target is not healthy: rolling back to $installed"
  systemctl stop tessera
  swap_in_prev
  rm -f "$INSTALL_DIR/.pre-update-backup"
  restore_db "$backup"
  sync_units
  start_service
  healthy || die "rolled back to $installed, but it is not healthy either; see journalctl -u tessera"
  die "update to $target failed its health check; $installed is running again with the pre-update database"
}

rollback() {
  local marker="$PREV/.pre-update-backup" backup current previous answer
  [[ -d "$PREV" ]] || die "no previous version in $PREV"
  [[ -f "$marker" ]] || die "$PREV records no pre-update backup; nothing to roll back to"
  backup="$(<"$marker")"
  [[ -f "$backup" ]] || die "the pre-update backup $backup is gone"
  previous="$(version_of "$PREV")"
  current="unknown"
  if [[ -f "$INSTALL_DIR/package.json" ]]; then current="$(version_of "$INSTALL_DIR")"; fi

  echo "This puts Tessera $previous back in place of $current and restores the database"
  echo "from $backup: everything recorded since that update is lost."
  read -r -p "Roll back? [y/N] " answer || answer=""
  [[ "$answer" == y ]] || die "not rolled back"

  step "stopping tessera and switching $INSTALL_DIR back to $previous"
  systemctl stop tessera
  swap_in_prev
  rm -f "$INSTALL_DIR/.pre-update-backup"
  restore_db "$backup"
  sync_units
  start_service
  healthy || die "rolled back to $previous, but it is not healthy; see journalctl -u tessera"
  echo "Rolled back to Tessera $previous."
}

main() {
  local tag="" force=false do_rollback=false arg
  for arg in "$@"; do
    case "$arg" in
      -h|--help) usage; return 0 ;;
      --force) force=true ;;
      --rollback) do_rollback=true ;;
      -*) usage_error "unknown option $arg" ;;
      *)
        [[ -z "$tag" ]] || usage_error "only one tag can be given"
        [[ "$arg" =~ $TAG_PATTERN ]] || usage_error "the tag must look like vX.Y.Z (got '$arg')"
        tag="$arg"
        ;;
    esac
  done
  if $do_rollback && { [[ -n "$tag" ]] || $force; }; then
    usage_error "--rollback takes no tag and no --force"
  fi

  [[ "$(id -u)" -eq 0 ]] || die "update.sh changes $INSTALL_DIR and the service: run it as root (sudo)"

  if [[ -e "$ENV_FILE" && ! -r "$ENV_FILE" ]]; then die "cannot read $ENV_FILE"; fi
  [[ ! -e "$INSTALL_DIR.swap" ]] || die "$INSTALL_DIR.swap is left over from an interrupted run; inspect and remove it"
  [[ "$TESSERA_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "TESSERA_REPO must look like owner/name"
  trap 'if [[ -n "$staging" ]]; then rm -rf "$staging"; fi' EXIT
  if $do_rollback; then rollback; else update "$tag" "$force"; fi
}

TESSERA_REPO="${TESSERA_REPO:-v3rm1n0/Tessera}"
INSTALL_DIR="${INSTALL_DIR:-/opt/tessera}"
INSTALL_DIR="${INSTALL_DIR%/}"
PREV="$INSTALL_DIR.prev"
NEW="$INSTALL_DIR.new"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
ENV_FILE="${TESSERA_ENV_FILE:-/etc/tessera/env}"

# everything runs inside main, so bash has read the whole file before the install it lives in moves
main "$@"
exit $?
