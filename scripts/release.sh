#!/usr/bin/env bash
# Cuts a release: bumps package.json, commits, tags vX.Y.Z and pushes both. The tag push starts
# .github/workflows/release.yml, which runs the tests again and creates the GitHub release.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bun run release [--dry-run] <patch|minor|major|X.Y.Z>

Needs a clean main that matches origin/main. Runs the install and the tests, then bumps
package.json, commits "chore: bump version to X.Y.Z", tags vX.Y.Z and, after you confirm,
pushes the commit and the tag to origin.

  --dry-run   check, install and test, then print the rest without changing anything
EOF
}

step() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
usage_error() { printf 'error: %s\n\n' "$*" >&2; usage >&2; exit 2; }

VERSION_PATTERN='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

dry_run=false
bump=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=true ;;
    -h|--help) usage; exit 0 ;;
    -*) usage_error "unknown option $arg" ;;
    *)
      [[ -z "$bump" ]] || usage_error "only one version can be given"
      bump="$arg"
      ;;
  esac
done
[[ -n "$bump" ]] || usage_error "say which version to release"
if [[ "$bump" != patch && "$bump" != minor && "$bump" != major && ! "$bump" =~ $VERSION_PATTERN ]]; then
  usage_error "the version must be patch, minor, major or X.Y.Z (got '$bump')"
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
[[ "$(git rev-parse --show-toplevel)" == "$root" ]] || die "$root is not the top of a git checkout"

step "checking the branch and the working tree"
branch="$(git symbolic-ref --quiet --short HEAD || true)"
[[ "$branch" == main ]] || die "releases are cut on main (you are on ${branch:-a detached HEAD})"
[[ -z "$(git status --porcelain)" ]] || die "the working tree is not clean; commit or stash first"
git remote get-url origin >/dev/null 2>&1 || die "there is no origin remote to push the release to"
git fetch --quiet origin
git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null || die "origin has no main branch"
[[ "$(git rev-parse main)" == "$(git rev-parse refs/remotes/origin/main)" ]] \
  || die "main and origin/main differ; pull or push first"

step "computing the version"
current="$(node -p 'require("./package.json").version')"
next="$(node -p '
  const [current, bump] = process.argv.slice(1);
  const parse = v => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v) ? v.split(".").map(Number) : null;
  const [major, minor, patch] = parse(current) ?? [];
  if (major === undefined) { console.error("package.json has no plain X.Y.Z version (" + current + ")"); process.exit(1); }
  const next = bump === "major" ? [major + 1, 0, 0]
    : bump === "minor" ? [major, minor + 1, 0]
    : bump === "patch" ? [major, minor, patch + 1]
    : parse(bump);
  const greater = next[0] - major || next[1] - minor || next[2] - patch;
  if (greater <= 0) { console.error("the new version must be greater than " + current + " (got " + bump + ")"); process.exit(1); }
  next.join(".");
' "$current" "$bump")" || exit 1
tag="v$next"
echo "$current -> $next"
if git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null; then die "the tag $tag already exists locally"; fi
status=0
git ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null || status=$?
case "$status" in
  0) die "the tag $tag already exists on origin" ;;
  2) ;;
  *) die "could not list the tags on origin" ;;
esac

step "installing dependencies"
bun install --frozen-lockfile
step "running the tests"
bun run test
[[ -z "$(git status --porcelain)" ]] || die "the install or the tests changed the working tree"

if $dry_run; then
  echo "Dry run: would set package.json to $next, commit \"chore: bump version to $next\","
  echo "tag $tag and push main and $tag to $(git remote get-url origin)."
  exit 0
fi

step "writing $next to package.json"
node -e '
  const fs = require("node:fs");
  const [file, version] = process.argv.slice(1);
  const text = fs.readFileSync(file, "utf8");
  let hits = 0;
  const updated = text.replace(/^(\s*"version"\s*:\s*")[^"]*(")/m, (_, before, after) => (hits++, before + version + after));
  if (hits !== 1 || JSON.parse(updated).version !== version) {
    console.error("could not find the version line in package.json");
    process.exit(1);
  }
  fs.writeFileSync(file, updated);
' package.json "$next"
[[ "$(git diff --numstat)" == $'1\t1\tpackage.json' ]] || die "package.json changed in more than the version line"

step "committing and tagging $tag"
git add package.json
git commit --quiet -m "chore: bump version to $next"
git tag -a "$tag" -m "$tag"

echo
echo "About to push to $(git remote get-url origin):"
git log --oneline refs/remotes/origin/main..main
echo "tag $tag -> $(git rev-parse --short "$tag^{commit}")"
read -r -p "Push main and $tag? [y/N] " answer || answer=""
if [[ "$answer" != y ]]; then
  git tag -d "$tag" >/dev/null
  git reset --quiet --keep HEAD~1
  die "not pushed; the bump commit and the tag were removed again"
fi

step "pushing main and $tag"
git push --atomic origin main "refs/tags/$tag"
echo "Released $tag. The release workflow creates the GitHub release once its tests pass."
